import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GenerationService, FRAME_WORKFLOW, REFERENCE_WORKFLOW } from '../server/generation.mjs';
import { createStudio } from '../server/main.mjs';

test('video workflow inspection queries each known app without uploading, submitting or exposing credentials', async () => {
  const calls = [], key = 'mock-workflow-key';
  const graph = { 'duration-control': { class_type: 'PrimitiveNode', inputs: { value: 5 }, _meta: { title: 'Duration', note: key } } };
  let stringify = false;
  const service = new GenerationService({ dataDir: '.', getRunningHubKey: () => key, fetchImpl: async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body.workflowId);
    const parsed = new URL(url);
    assert.equal(parsed.href, 'https://www.runninghub.ai/api/openapi/getJsonApiFormat');
    assert.equal(parsed.search, '');
    assert.equal(options.method, 'POST');
    assert.deepEqual(Object.keys(body).sort(), ['apiKey', 'workflowId']);
    assert.equal(body.apiKey, key);
    assert.equal(options.headers.Authorization, `Bearer ${key}`);
    return Response.json({ code: 0, data: { prompt: stringify ? JSON.stringify(graph) : graph, apiKey: key, ignored: 'provider metadata' } });
  } });
  try {
    for (const [mode, workflowId] of [['frames', FRAME_WORKFLOW], ['reference', REFERENCE_WORKFLOW]]) {
      const result = await service.videoWorkflowInfo(mode);
      const expected = structuredClone(graph); expected['duration-control']._meta.note = '[REDACTED]';
      assert.deepEqual(result, { workflowId, workflow: expected });
      assert.doesNotMatch(JSON.stringify(result), /mock-workflow-key|apiKey|provider metadata/);
      assert.equal(calls.at(-1), workflowId);
      stringify = true;
    }
    assert.equal(calls.length, 2);
  } finally { service.close(); }
});

test('unsupported modes fail before authentication or network; malformed workflow graphs fail clearly', async () => {
  let calls = 0, keyReads = 0, prompt;
  const service = new GenerationService({ dataDir: '.', getRunningHubKey: () => { keyReads++; return 'mock-key'; }, fetchImpl: async () => {
    calls++;
    return Response.json({ code: 0, data: { prompt } });
  } });
  try {
    for (const mode of [undefined, null, '', 'anything', '__proto__', 'toString', ['frames']]) {
      await assert.rejects(service.videoWorkflowInfo(mode), { status: 400 });
    }
    assert.equal(calls, 0); assert.equal(keyReads, 0);
    for (const invalid of [undefined, null, [], 'not JSON', '5', 'null']) {
      prompt = invalid;
      await assert.rejects(service.videoWorkflowInfo('frames'), error => error.status === 502 && /节点结构/.test(error.message));
    }
    assert.equal(calls, 6);
  } finally { service.close(); }
});

test('HTTP video workflow inspection returns only schema and creates no project or generation task', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'studio-workflow-info-'));
  const calls = [], graph = { 'first-image': { class_type: 'LoadImage', inputs: { image: 'None' } } };
  const studio = createStudio({ dataDir, importExample: false, forgeSeed: false, generationOptions: {
    getRunningHubKey: () => 'mock-key', inspectCodexImpl: async () => ({}), fetchImpl: async (url, options) => {
      calls.push({ url: String(url), method: options.method, workflowId: JSON.parse(options.body).workflowId });
      return Response.json({ code: 0, data: { prompt: JSON.stringify(graph), apiKey: 'mock-key' } });
    },
  } });
  const server = studio.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${base}/api/video-workflows/frames`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { workflowId: FRAME_WORKFLOW, workflow: graph });
    assert.deepEqual(calls, [{ url: 'https://www.runninghub.ai/api/openapi/getJsonApiFormat', method: 'POST', workflowId: FRAME_WORKFLOW }]);
    assert.equal((await fetch(`${base}/api/video-workflows/unknown`)).status, 400);
    assert.equal(calls.length, 1);
    assert.deepEqual(studio.store.state().projects, []);
    assert.deepEqual(studio.store.allJobs(), []);
  } finally {
    await new Promise(resolve => server.close(resolve));
    studio.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
