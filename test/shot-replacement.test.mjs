import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStudio } from '../server/main.mjs';

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'studio-shot-replacement-'));
  const studio = createStudio({ dataDir, importExample: false, forgeSeed: false,
    generationOptions: { inspectCodexImpl: async () => ({}), getRunningHubKey: () => '' } });
  const server = studio.app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    studio.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const originalMarkdown = [
    '# 替换镜头测试', '### 场景A：房间', '### 第一场：收尾',
    ...[80, 81, 82, 83].flatMap(code => [
      `#### 镜头 ${code}-A｜原镜头${code}`, '- **时长**：3s', '- **画面内容**：角色停住。',
      '- **AI视频提示词**：原提示词。',
    ]),
  ].join('\n');
  const imported = studio.store.importMarkdown(originalMarkdown, '收尾.md');
  const [before, importedFirst, last, after] = imported.shots;
  const first = studio.store.updateEntity(imported.id, importedFirst.id, {
    baseVersion: importedFirst.currentVersion, data: { videoPrompt: '用户保存过的旧提示词。' },
  });
  const oldBoard = studio.store.createStoryboard(imported.id, { shotIds: [first.id, last.id], name: '原故事板' });
  const unaffectedBoard = studio.store.createStoryboard(imported.id, { shotIds: [before.id], name: '保留故事板' });
  const state = await (await fetch(`${base}/api/state?projectId=${imported.id}`)).json();
  const headers = { 'Content-Type': 'application/json', 'X-Studio-Token': state.csrfToken };
  const makeShot = (shot, duration = 4) => ({ id: shot.id, name: `新版${shot.code}`, data: {
    ...shot.data, action: '角色转头。', duration, videoPrompt: '新镜头提示词。',
  } });
  const makeBoard = shotCodes => ({ shotCodes, name: '新版连续镜头', data: {
    imageRequirements: '采用两格参考。', videoRequirements: '主观手持连续。', finalPrompt: '保持同一主观镜头。',
  } });
  const body = {
    episodeNumber: 1,
    baseVersions: Object.fromEntries([first, last, oldBoard].map(e => [e.id, e.currentVersion])),
    shots: [makeShot(first), makeShot(last)],
    storyboards: [makeBoard([first.code, last.code])],
  };
  return { studio, dataDir, base, projectId: imported.id, before, first, last, after, oldBoard, unaffectedBoard,
    makeShot, makeBoard, body, originalMarkdown,
    replace: payload => fetch(`${base}/api/projects/${imported.id}/replace-shots`, {
      method: 'POST', headers, body: JSON.stringify(payload),
    }),
    state: async () => (await (await fetch(`${base}/api/state?projectId=${imported.id}`)).json()).project,
  };
}

test('HTTP shot replacement uses fresh ordered entries and keeps old media, versions and jobs accessible', async t => {
  const f = await fixture(t);
  const { store } = f.studio;
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC1sAAAAASUVORK5CYII=', 'base64');
  await writeFile(join(f.dataDir, 'old.png'), image);
  for (const [entity, id] of [[f.first, 'old-shot-image'], [f.oldBoard, 'old-board-image']]) {
    store.addMedia(f.projectId, entity.id, { id, kind: 'image', file: 'old.png', baseVersion: entity.currentVersion });
    store.adopt(f.projectId, entity.id, id);
  }
  const oldJob = store.createJob({ id: 'old-job', projectId: f.projectId, entityId: f.oldBoard.id, kind: 'video', status: 'ready',
    snapshot: { prompt: '旧提交快照。', baseVersion: f.oldBoard.currentVersion, references: [{ mediaId: 'old-board-image' }] } });
  const pendingImage = store.createJob({ id: 'old-local-image', projectId: f.projectId, entityId: f.first.id, kind: 'image',
    status: 'awaiting_delivery', snapshot: { prompt: '旧图片请求。', baseVersion: f.first.currentVersion } });
  const original = store.getProject(f.projectId);
  const response = await f.replace(f.body);
  assert.equal(response.status, 201, await response.clone().text());
  const { archiveId, shots, storyboards } = await response.json();
  const current = await f.state();

  assert.deepEqual(current.shots.map(shot => shot.id), [f.before.id, ...shots.map(shot => shot.id), f.after.id]);
  assert.deepEqual(shots.map(shot => shot.code), [f.first.code, f.last.code]);
  assert.ok(shots.every(shot => ![f.first.id, f.last.id].includes(shot.id) && !shot.media.length && shot.adoptedMediaId === null));
  assert.deepEqual(shots.map(shot => shot.data), f.body.shots.map(shot => shot.data));
  assert.equal(storyboards.length, 1);
  assert.notEqual(storyboards[0].id, f.oldBoard.id);
  assert.deepEqual(storyboards[0].data, { shotIds: shots.map(shot => shot.id), ...f.body.storyboards[0].data });
  assert.deepEqual(current.storyboards.map(board => board.id), [f.unaffectedBoard.id, storyboards[0].id]);
  assert.deepEqual(store.getEntity(f.projectId, f.unaffectedBoard.id), f.unaffectedBoard);
  assert.equal(current.summaryDuration, original.summaryDuration + 2);
  assert.deepEqual(current.source, original.source);

  const archive = current.shotMergeArchives.find(item => item.kind === 'replacement' && item.id === archiveId);
  assert.deepEqual(archive.shots, original.shots.slice(1, 3));
  assert.deepEqual(archive.storyboards, [original.storyboards.find(board => board.id === f.oldBoard.id)]);
  for (const id of ['old-shot-image', 'old-board-image']) {
    const media = await fetch(`${f.base}/api/media/${id}`);
    assert.equal(media.status, 200);
    assert.deepEqual(Buffer.from(await media.arrayBuffer()), image);
  }
  assert.deepEqual((await (await fetch(`${f.base}/api/jobs/${oldJob.id}`)).json()).job, oldJob);
  const retiredImage = (await (await fetch(`${f.base}/api/jobs/${pendingImage.id}`)).json()).job;
  assert.equal(retiredImage.status, 'interrupted');
  assert.deepEqual(retiredImage.snapshot, pendingImage.snapshot);
});

test('HTTP shot replacement rejects stale versions, gaps and partial storyboards without changes', async t => {
  const f = await fixture(t);
  const unchanged = await f.state();
  for (const entity of [f.first, f.oldBoard]) {
    const response = await f.replace({ ...f.body, baseVersions: { ...f.body.baseVersions, [entity.id]: 'stale' } });
    assert.equal(response.status, 409, await response.clone().text());
    assert.equal((await response.json()).code, 'VERSION_CONFLICT');
  }

  const partial = await f.replace({ ...f.body, shots: [f.makeShot(f.last)], storyboards: [f.makeBoard([f.last.code])] });
  assert.equal(partial.status, 409, await partial.clone().text());

  const skipped = await f.replace({ ...f.body,
    baseVersions: { [f.before.id]: f.before.currentVersion, [f.after.id]: f.after.currentVersion,
      [f.unaffectedBoard.id]: f.unaffectedBoard.currentVersion },
    shots: [f.makeShot(f.before), f.makeShot(f.after)],
    storyboards: [f.makeBoard([f.before.code]), f.makeBoard([f.after.code])],
  });
  assert.equal(skipped.status, 409, await skipped.clone().text());

  const invalid = await f.replace({ ...f.body,
    storyboards: [f.makeBoard([f.first.code]), f.makeBoard([f.last.code, f.after.code])],
  });
  assert.equal(invalid.status, 400, await invalid.clone().text());

  const inFlight = f.studio.store.createJob({ projectId: f.projectId, entityId: f.unaffectedBoard.id, kind: 'video', status: 'running',
    snapshot: { dependencyVersions: { [f.first.id]: f.first.currentVersion } } });
  const blocked = await f.replace(f.body);
  assert.equal(blocked.status, 409, await blocked.clone().text());
  assert.deepEqual(await f.state(), unchanged);
  assert.deepEqual(f.studio.store.getJob(inFlight.id), inFlight);
});

test('HTTP shot replacement can remove one shot and keep a board neighbor without rewriting it', async t => {
  const f = await fixture(t);
  const { store } = f.studio;
  const board = store.updateEntity(f.projectId, f.oldBoard.id, {
    baseVersion: f.oldBoard.currentVersion, data: { shotIds: [f.first.id, f.last.id, f.after.id] },
  });
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC1sAAAAASUVORK5CYII=', 'base64');
  await writeFile(join(f.dataDir, 'remaining.png'), image);
  for (const [shot, id] of [[f.last, 'removed-image'], [f.after, 'kept-image']]) {
    store.addMedia(f.projectId, shot.id, { id, kind: 'image', file: 'remaining.png', baseVersion: shot.currentVersion });
    store.adopt(f.projectId, shot.id, id);
  }
  const kept = store.getEntity(f.projectId, f.after.id);
  const payload = {
    episodeNumber: 1,
    baseVersions: Object.fromEntries([f.first, f.last, kept, board].map(e => [e.id, e.currentVersion])),
    shots: [f.makeShot(f.first)],
    removeShotIds: [f.last.id],
    keepShotIds: [kept.id],
    storyboards: [f.makeBoard([f.first.code, kept.code])],
  };
  const original = await f.state();
  const badRequests = [
    [400, { ...payload, removeShotIds: [f.last.id, f.last.id] }],
    [400, { ...payload, keepShotIds: [kept.id, f.first.id] }],
    [400, { ...payload, keepShotIds: [kept.id, f.last.id] }],
    [409, { ...payload, keepShotIds: [] }],
    [409, { ...payload, baseVersions: { ...payload.baseVersions, [kept.id]: 'stale' } }],
    [400, { ...payload, storyboards: [f.makeBoard([f.first.code, f.last.code, kept.code])] }],
  ];
  for (const [status, request] of badRequests) {
    const rejected = await f.replace(request);
    assert.equal(rejected.status, status, await rejected.clone().text());
    assert.deepEqual(await f.state(), original);
  }

  const response = await f.replace(payload);
  assert.equal(response.status, 201, await response.clone().text());
  const { archiveId, shots: [replaced], storyboards: [rebuilt] } = await response.json();
  const current = await f.state();
  assert.notEqual(replaced.id, f.first.id);
  assert.deepEqual(current.shots.map(shot => shot.id), [f.before.id, replaced.id, kept.id]);
  assert.deepEqual(store.getEntity(f.projectId, kept.id), kept);
  assert.deepEqual(current.storyboards.map(item => item.id), [rebuilt.id, f.unaffectedBoard.id]);
  assert.notEqual(rebuilt.id, board.id);
  assert.equal(rebuilt.code, board.code);
  assert.equal(rebuilt.order, board.order);
  assert.deepEqual(rebuilt.data.shotIds, [replaced.id, kept.id]);
  assert.equal(current.summaryDuration, original.summaryDuration - 2);
  const archive = current.shotMergeArchives.find(item => item.id === archiveId);
  assert.deepEqual(archive.shots.map(shot => shot.id), [f.first.id, f.last.id]);
  assert.deepEqual(archive.storyboards, [board]);
  const removedMedia = await fetch(`${f.base}/api/media/removed-image`);
  assert.equal(removedMedia.status, 200);
  assert.deepEqual(Buffer.from(await removedMedia.arrayBuffer()), image);
});
