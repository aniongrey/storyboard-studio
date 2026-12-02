import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStudio } from '../server/main.mjs';

test('workspace summaries load and select a project while capabilities are still pending', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'studio-workspace-loading-'));
  const probeStarted = Promise.withResolvers(), probe = Promise.withResolvers();
  const studio = createStudio({ dataDir, importExample: false, forgeSeed: false, generationOptions: {
    inspectCodexImpl() { probeStarted.resolve(); return probe.promise; },
    getRunningHubKey: () => '',
  } });
  const server = studio.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (path, options) => {
    const response = await fetch(base + path, { signal: AbortSignal.timeout(5000), ...options });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const summaryQuery = 'workspace=1&summary=1';
  try {
    const source = '# 作品一\n### 场景A：家\n### 第一场：开场\n#### 镜头 01-A｜开门\n- **时长**：3s';
    const first = studio.store.importMarkdown(source, '作品一.md');
    const second = studio.store.importMarkdown(source.replace('作品一', '作品二'), '作品二.md');
    studio.store.addEpisode(first.id, 2, '回家');
    const shot = first.shots[0];
    const image = studio.store.addMedia(first.id, shot.id, { file: 'fixture.png', kind: 'image',
      baseVersion: shot.currentVersion, prompt: '只在完整工作区读取的提示词' });
    studio.store.updateEntity(first.id, shot.id, { baseVersion: shot.currentVersion, name: '推门' });
    const job = studio.store.createJob({ projectId: first.id, entityId: shot.id, kind: 'image',
      status: 'ready', snapshot: { prompt: '任务历史' } });
    const before = studio.store.getProject(first.id);

    const capabilities = request('/api/capabilities');
    await Promise.race([probeStarted.promise, capabilities]);
    const initial = await request(`/api/state?${summaryQuery}`);
    assert.equal(initial.project.id, second.id);
    assert.deepEqual(initial.projects.map(project => project.id), [first.id, second.id]);
    const select = projectId => ({ method: 'POST', headers: { 'Content-Type': 'application/json',
      'X-Studio-Token': initial.csrfToken }, body: JSON.stringify({ projectId }) });
    const summary = await request(`/api/projects/select?${summaryQuery}`, select(first.id));
    assert.equal(summary.workspaceSummary, true);
    assert.equal('capabilities' in summary, false);
    assert.equal(summary.project.id, first.id);
    assert.deepEqual(summary.project.episodes, [1, 2]);
    assert.deepEqual(summary.project.episodeNames, { 2: '回家' });
    assert.equal(summary.project.storySceneCount, before.storyScenes.length);
    assert.deepEqual(summary.project.versions, before.versions.slice(-1));
    assert.deepEqual(summary.project.assets, before.assets.map(({ id, type }) => ({ id, type })));
    assert.deepEqual(summary.project.shots, [{ id: shot.id, type: 'shot', data: { episodeNumber: 1, duration: 3 } }]);
    assert.equal(summary.project.source.filename, '作品一.md');
    assert.equal('text' in summary.project.source, false);
    assert.equal(summary.jobCount, 1);
    assert.deepEqual(summary.jobs, []);
    assert.deepEqual(summary.autoRuns, []);
    assert.ok(Array.isArray(summary.voicePresets));
    assert.deepEqual(studio.store.getProject(), before);
    assert.deepEqual(await request(`/api/state?${summaryQuery}`), summary);

    const full = await request('/api/state?workspace=1');
    assert.equal('capabilities' in full, false);
    assert.equal(full.project.source.text, source);
    assert.ok(full.project.shots[0].media.some(media => media.id === image.id && media.stale));
    assert.deepEqual(full.jobs, [job]);

    probe.resolve({ available: true, loggedIn: true });
    const reported = (await capabilities).capabilities;
    assert.equal(reported.codex.loggedIn, true);
    assert.equal(reported.runninghub.videoControls.defaultInstanceType, 'default');
    const legacy = await request('/api/state');
    assert.deepEqual(legacy.capabilities, reported);
    assert.deepEqual(legacy.project, full.project);
    assert.deepEqual(await request('/api/projects/select', select(second.id)), { project: second });
  } finally {
    probe.resolve({});
    await new Promise(resolve => server.close(resolve));
    studio.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
