import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createStudio } from '../server/main.mjs';
import { createImageThumbnails } from '../server/media.mjs';

const run = promisify(execFile);

test('thumbnail conversion is limited and shared by concurrent requests for the same version', async () => {
  const calls = [];
  const gates = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  const thumbnail = createImageThumbnails(file => {
    const gate = gates[calls.length];
    calls.push(file);
    return gate.promise;
  });
  const first = thumbnail('first', 'v1');
  assert.equal(thumbnail('first', 'v1'), first);
  const second = thumbnail('second', 'v1');
  const abandoned = thumbnail('abandoned', 'v1', () => false);
  const third = thumbnail('third', 'v1', () => false);
  assert.equal(thumbnail('third', 'v1'), third);
  assert.deepEqual(calls, ['first', 'second']);
  gates[1].reject(new Error('convert failed'));
  assert.equal(await second, null);
  assert.equal(await abandoned, null);
  assert.deepEqual(calls, ['first', 'second', 'third']);
  gates[0].resolve(Buffer.from('first result'));
  gates[2].resolve(Buffer.from('third result'));
  const image = await first;
  await third;
  assert.equal(thumbnail('first', 'v1'), image);
  const revised = thumbnail('first', 'v2');
  assert.deepEqual(calls, ['first', 'second', 'third', 'first']);
  gates[3].resolve(Buffer.from('revised result'));
  assert.deepEqual(await revised, Buffer.from('revised result'));
});

test('the media route serves smaller thumbnails, full originals and fallback bytes', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'studio-thumbnails-'));
  const studio = createStudio({ dataDir, importExample: false, forgeSeed: false });
  const server = studio.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const project = studio.store.importMarkdown('# 缩略图测试\n### 第一场：开场\n#### 镜头 01-A｜开门\n- **时长**：3s', '缩略图.md');
    const shot = project.shots[0];
    const addImage = (file, sha256) => studio.store.addMedia(project.id, shot.id, { file, kind: 'image', mime: 'image/png', sha256, baseVersion: shot.currentVersion });
    const originalFile = path.join(dataDir, 'original.png');
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=960x640', '-frames:v', '1', originalFile], { windowsHide: true });
    const original = await readFile(originalFile);
    const media = addImage('original.png', 'original-hash');
    const url = `http://127.0.0.1:${server.address().port}/api/media/${media.id}?v=${media.sha256}`;
    const preview = await fetch(`${url}&thumbnail=1`);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('content-type'), 'image/webp');
    assert.match(preview.headers.get('cache-control'), /private.*immutable/);
    const bytes = Buffer.from(await preview.arrayBuffer());
    assert.ok(bytes.length < original.length);
    const thumbnailFile = path.join(dataDir, 'test-preview.webp');
    await writeFile(thumbnailFile, bytes);
    const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', thumbnailFile], { windowsHide: true });
    assert.equal(stdout.trim(), '480,320');
    const originalResponse = await fetch(url);
    assert.equal(originalResponse.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await originalResponse.arrayBuffer()), original);

    const oldBytes = Buffer.from('image bytes with an unsupported encoding');
    await writeFile(path.join(dataDir, 'unsupported.png'), oldBytes);
    const old = addImage('unsupported.png', 'unsupported-hash');
    const fallback = await fetch(`http://127.0.0.1:${server.address().port}/api/media/${old.id}?thumbnail=1`);
    assert.equal(fallback.status, 200);
    assert.equal(fallback.headers.get('content-type'), 'image/png');
    assert.match(fallback.headers.get('cache-control'), /no-cache/);
    assert.deepEqual(Buffer.from(await fallback.arrayBuffer()), oldBytes);
  } finally {
    await new Promise(resolve => server.close(resolve));
    studio.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
