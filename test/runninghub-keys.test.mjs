import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStudio } from '../server/main.mjs';
import { saveRunningHubKey, getRunningHubKeys } from '../server/secrets.mjs';

test('RunningHub settings add and remove encrypted keys, protect active tasks and retain legacy ownership', { skip: process.platform !== 'win32' }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'studio-multi-key-'));
  const oldFile = process.env.STUDIO_SECRET_FILE, oldKey = process.env.RUNNINGHUB_API_KEY;
  process.env.STUDIO_SECRET_FILE = join(temp, 'keys.dpapi');
  process.env.RUNNINGHUB_API_KEY = '';
  const keys = ['test-pool-original-1234567890', 'test-pool-second-1234567890', 'test-pool-third-1234567890'];
  let studio, server;
  try {
    saveRunningHubKey(keys[0]);
    const queries = [];
    studio = createStudio({ dataDir: join(temp, 'data'), importExample: false, forgeSeed: false, generationOptions: {
      inspectCodexImpl: async () => ({}), pollIntervalMs: 1000000,
      fetchImpl: async (url, options) => {
        assert.ok(url.endsWith('/query'));
        queries.push(options.headers.Authorization);
        return Response.json({ status: 'RUNNING' });
      },
    } });
    const legacy = studio.store.createJob({ kind: 'video', purpose: 'video_reference', projectId: null, entityId: null,
      status: 'running', taskId: '1234567890', snapshot: { legacy: true } });
    server = studio.app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = body => fetch(`${base}/api/settings/runninghub`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Studio-Token': studio.csrfToken }, body: JSON.stringify(body) });
    let response = await post({ keys: [keys[1]] });
    assert.equal(response.status, 200);
    let result = await response.json();
    assert.equal(result.keyCount, 2);
    assert.equal(result.settings.videoConcurrency, 6);
    assert.deepEqual(result.keys.map(key => key.activeCount), [1, 0]);
    assert.ok(keys.every(key => !JSON.stringify(result).includes(key)));
    const originalId = result.keys[0].id, secondId = result.keys[1].id;
    assert.equal(studio.store.getJob(legacy.id).runningHubKeyId, originalId);
    assert.deepEqual(studio.store.getJob(legacy.id).snapshot, { legacy: true });
    response = await post({ enabledKeyId: originalId, enabled: false });
    result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.enabledKeyCount, 1);
    assert.equal(result.totalConcurrency, 3);
    assert.equal(result.keys[0].enabled, false);
    await studio.generation.retry(legacy.id);
    assert.deepEqual(queries, [`Bearer ${keys[0]}`]);
    assert.equal((await post({ enabledKeyId: originalId, enabled: 'false' })).status, 400);
    response = await post({ keys: [keys[1]] });
    assert.equal((await response.json()).keyCount, 2);
    assert.equal(getRunningHubKeys()[0].enabled, false);
    response = await post({ enabledKeyId: originalId, enabled: true });
    assert.equal((await response.json()).settings.videoConcurrency, 6);
    assert.equal((await post({ removeKeyId: originalId })).status, 409);
    assert.equal((await post({ key: keys[2] })).status, 409);
    assert.equal((await post({ keys: ['bad'] })).status, 400);
    assert.deepEqual(getRunningHubKeys().map(entry => entry.key), keys.slice(0, 2));
    response = await post({ removeKeyId: secondId });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).settings.videoConcurrency, 3);
    const concurrent = await Promise.all([post({ keys: [keys[1]] }), post({ keys: [keys[2]] })]);
    for (const response of concurrent) assert.equal(response.status, 200);
    assert.deepEqual(new Set(getRunningHubKeys().map(entry => entry.key)), new Set(keys));
    await studio.generation.retry(legacy.id);
    assert.deepEqual(queries, [`Bearer ${keys[0]}`, `Bearer ${keys[0]}`]);
    studio.store.updateJob(legacy.id, { status: 'ready' });
    response = await post({ removeKeyId: originalId });
    result = await response.json();
    assert.equal(result.keyCount, 2);
    assert.equal(result.settings.videoConcurrency, 6);
    assert.equal(studio.store.getJob(legacy.id).runningHubKeyId, originalId);
    assert.ok(keys.every(key => !JSON.stringify(studio.store.state()).includes(key)));
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    studio?.close();
    if (oldFile === undefined) delete process.env.STUDIO_SECRET_FILE; else process.env.STUDIO_SECRET_FILE = oldFile;
    if (oldKey === undefined) delete process.env.RUNNINGHUB_API_KEY; else process.env.RUNNINGHUB_API_KEY = oldKey;
    await rm(temp, { recursive: true, force: true });
  }
});

test('settings expose an additive password form, key list and guarded removal', async () => {
  const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const settings = source.slice(source.indexOf('function showSettings()'));
  assert.match(settings, /type:'password'.*要新增的 RunningHub/);
  assert.match(settings, /saveKeys\(\{keys:\[key\]\}/);
  assert.match(settings, /disabled:key.activeCount>0/);
  assert.match(settings, /removeKeyId:key.id/);
  assert.match(settings, /role:'switch','aria-checked':String\(key.enabled\)/);
  assert.match(settings, /enabledKeyId:key.id,enabled:!key.enabled/);
  assert.match(settings, /invalidatePreview\(\);renderKeys\(\)/);
});
