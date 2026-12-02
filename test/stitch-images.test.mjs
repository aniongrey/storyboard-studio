import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { stitchImages } from '../scripts/stitch-images.mjs';
import { createStudio } from '../server/main.mjs';

const run = promisify(execFile);

async function sample(file, x, y) {
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', file, '-vf', `crop=1:1:${x}:${y}`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer', windowsHide: true });
  return [...stdout];
}

test('four images keep their order; short grids leave white cells and never overwrite', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-image-grid-'));
  try {
    const files = [];
    for (const color of ['red', 'lime', 'blue', 'yellow']) {
      const file = join(directory, `${color}.png`);
      await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=${color}:s=32x18`, '-frames:v', '1', file], { windowsHide: true });
      files.push(file);
    }
    const output = await stitchImages(files, join(directory, 'four.png'));
    const expected = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]];
    for (let index = 0; index < 4; index++) {
      const pixel = await sample(output, 640 + index % 2 * 1280, 360 + Math.floor(index / 2) * 720);
      assert.ok(pixel.every((channel, position) => Math.abs(channel - expected[index][position]) < 5));
    }
    const before = await readFile(output);
    await assert.rejects(stitchImages(files, output));
    assert.deepEqual(await readFile(output), before);
    const short = await stitchImages(files.slice(0, 3), join(directory, 'three.png'));
    assert.deepEqual(await sample(short, 1920, 1080), [255, 255, 255]);
    await assert.rejects(stitchImages([], join(directory, 'empty.png')), /1至4/);
    await assert.rejects(stitchImages([...files, files[0]], join(directory, 'five.png')), /1至4/);
    await assert.rejects(stitchImages(files, files[0]));
    await assert.rejects(stitchImages(files, join(directory, 'bad.jpg')), /PNG/);
    const video = join(directory, 'not-an-image.png');
    await writeFile(video, Buffer.from('0000ftyp000000000000000000000000'));
    await assert.rejects(stitchImages([video], join(directory, 'invalid.png')), /只能是图片/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('the storyboard action composes adopted shots in saved order and keeps the result as a candidate', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'studio-storyboard-grid-'));
  const studio = createStudio({ dataDir, forgeSeed: false, generationOptions: { getRunningHubKey: () => '' } });
  const server = studio.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const { store } = studio;
    const project = store.updateProject(store.state().project.id, { aspectRatio: '9:16' });
    const [first, second] = project.shots;
    const board = store.createStoryboard(project.id, { shotIds: [second.id, first.id] });
    const compose = (baseVersion = board.currentVersion) => fetch(`${base}/api/projects/${project.id}/storyboards/${board.id}/compose-image`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Studio-Token': studio.csrfToken }, body: JSON.stringify({ baseVersion }),
    });
    assert.equal((await compose('stale')).status, 409);
    for (const [owner, color] of [[first, 'red'], [second, 'lime'], [board, 'blue']]) {
      const file = `${color}.png`;
      const path = join(dataDir, file);
      await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=${color}:s=18x32`, '-frames:v', '1', path], { windowsHide: true });
      const image = store.addMedia(project.id, owner.id, { file, baseVersion: owner.currentVersion, mime: 'image/png', kind: 'image', sha256: createHash('sha256').update(await readFile(path)).digest('hex') });
      if (owner.id !== second.id) store.adopt(project.id, owner.id, image.id);
    }
    const initial = store.getEntity(project.id, board.id);
    const rejected = await compose();
    assert.equal(rejected.status, 409);
    assert.ok((await rejected.json()).error.includes(second.code));
    assert.deepEqual(store.getEntity(project.id, board.id).media, initial.media);
    const selected = store.getEntity(project.id, second.id).media[0];
    store.adopt(project.id, second.id, selected.id);
    const created = await compose();
    const result = await created.json();
    assert.equal(created.status, 201, result.error);
    const { media } = result;
    assert.deepEqual([media.metadata.width, media.metadata.height], [1440, 2560]);
    assert.deepEqual(media.metadata.storyboardSource.shotIds, [second.id, first.id]);
    const file = join(dataDir, media.file);
    const pixels = await Promise.all([[360, 640], [1080, 640], [360, 1920], [1080, 1920]].map(([x, y]) => sample(file, x, y)));
    const expected = [[0, 255, 0], [255, 0, 0], [255, 255, 255], [255, 255, 255]];
    assert.ok(pixels.every((pixel, index) => pixel.every((value, channel) => Math.abs(value - expected[index][channel]) < 5)));
    const saved = store.getEntity(project.id, board.id);
    assert.equal(saved.currentVersion, board.currentVersion);
    assert.equal(saved.adoptedMediaIds.image, initial.adoptedMediaIds.image);
    assert.deepEqual(saved.media.map(item => item.id), [initial.media[0].id, media.id]);
  } finally {
    await new Promise(resolve => server.close(resolve));
    studio.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
