import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createStudio } from '../server/main.mjs';
import { StudioStore } from '../server/store.mjs';
import { DEFAULT_VIDEO_CONFIG } from '../server/generation.mjs';
import { storyboardVideoReferences } from '../server/autoqueue.mjs';
import { composeStoryboardPrompt, formatStoryboardFinalPrompt, previewSequence, storyboardProblem } from '../public/storyboard.mjs';

test('merge archives the original storyboards and prepares one continuous take from separate ordered grids', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'studio-storyboard-merge-'));
  const studio = createStudio({ dataDir, importExample: false, forgeSeed: false,
    generationOptions: { getRunningHubKey: () => 'fake-testing-provider', fetchImpl: async url => {
      assert.ok(url.endsWith('/media/upload/binary'));
      return Response.json({ data: { fileName: 'openapi/testing-grid.png' } });
    } } });
  const server = studio.app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    studio.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'Content-Type': 'application/json', 'X-Studio-Token': studio.csrfToken };
  const post = (path, body) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const { store } = studio;
  const imported = store.importMarkdown([
    '# 连续镜头测试', '### 场景A：房间', '### 第一场：前行',
    ...Array.from({ length: 9 }, (_, i) => [`#### 镜头 ${i + 10}-A｜动作${i + 1}`, '- **时长**：2s', '- **画面内容**：向前移步。']).flat(),
  ].join('\n'), '连续镜头.md');
  const project = store.updateProject(imported.id, { aspectRatio: '16:9' });
  const shotIds = project.shots.map(shot => shot.id);
  const segments = [shotIds.slice(0, 4), shotIds.slice(4, 7), shotIds.slice(7, 8)];
  const boards = [...segments, shotIds.slice(8)].map(ids => store.createStoryboard(project.id, { shotIds: ids }));
  const [first, second, third, independent] = boards;
  const oldFile = Buffer.from('old-video-bytes');
  await writeFile(join(dataDir, 'old.mp4'), oldFile);
  const oldMedia = store.addMedia(project.id, first.id, { kind: 'video', file: 'old.mp4', mime: 'video/mp4', baseVersion: first.currentVersion });
  store.adopt(project.id, first.id, oldMedia.id);
  const oldJob = store.createJob({ id: 'existing-video', projectId: project.id, entityId: first.id, kind: 'video',
    status: 'ready', snapshot: { prompt: '原视频提示词。' }, outputs: [oldMedia] });
  const passiveJob = store.createJob({ id: 'old-image-request', projectId: project.id, entityId: second.id,
    kind: 'image', status: 'awaiting_delivery', snapshot: { prompt: '原图片提示词。' } });
  const liveJob = store.createJob({ id: 'ongoing-video', projectId: project.id, entityId: second.id,
    kind: 'video', status: 'running', taskId: 'test-task-id' });
  const originalShots = store.getProject(project.id).shots;
  const before = store.getProject(project.id);
  const mergePath = `/api/projects/${project.id}/merge-storyboards`;
  const payload = { boardIds: [third.id, first.id, second.id], baseVersions: Object.fromEntries(boards.map(board => [board.id, board.currentVersion])),
    name: '一条手持镜头', data: { videoRequirements: '情绪驱动手持。', finalPrompt: '保持同一机位，不切镜。' } };
  assert.equal((await post(mergePath, { ...payload, baseVersions: { ...payload.baseVersions, [first.id]: 'stale' } })).status, 409);
  assert.equal((await post(mergePath, { ...payload, boardIds: [first.id, third.id] })).status, 409);
  assert.equal((await post(mergePath, payload)).status, 409);
  assert.deepEqual(store.getProject(project.id), before);
  store.updateJob(liveJob.id, { status: 'cancelled' });
  const merged = await post(mergePath, payload);
  assert.equal(merged.status, 201, await merged.clone().text());
  const { storyboard, archiveId } = await merged.json();
  let current = store.getProject(project.id);
  assert.deepEqual(current.shots, originalShots);
  assert.deepEqual(current.storyboards.map(board => board.id), [storyboard.id, independent.id]);
  assert.equal(storyboard.code, first.code);
  assert.equal(storyboard.order, first.order);
  assert.deepEqual(storyboard.data.shotSegments, segments);
  assert.deepEqual(storyboard.data.shotIds, segments.flat());
  assert.equal(storyboardProblem(current, storyboard.data.shotIds, storyboard.id), '');
  assert.match(storyboardProblem(current, storyboard.data.shotIds), /1至6/);
  assert.deepEqual(storyboard.adoptedMediaIds, { video: null, image: null, audio: null });
  const archive = current.shotMergeArchives.find(entry => entry.id === archiveId);
  assert.equal(archive.kind, 'storyboard-merge');
  assert.deepEqual(archive.storyboards, before.storyboards.slice(0, 3));
  assert.deepEqual(archive.shots, []);
  assert.deepEqual(store.getJob(oldJob.id), oldJob);
  assert.equal(store.getJob(passiveJob.id).status, 'interrupted');
  assert.deepEqual(store.getJob(passiveJob.id).snapshot, passiveJob.snapshot);
  assert.deepEqual(Buffer.from(await (await fetch(`${base}/api/media/${oldMedia.id}`)).arrayBuffer()), oldFile);

  assert.match(composeStoryboardPrompt(current, storyboard, 'video'), /one full-screen uninterrupted take/);
  const draft = formatStoryboardFinalPrompt(current, storyboard);
  assert.match(draft, /\[Beat 8\].*top-left panel of <Picture 3>/);
  assert.doesNotMatch(draft, /the shot cuts|undefined panel/);
  const saved = store.updateEntity(project.id, storyboard.id, { baseVersion: storyboard.currentVersion, data: { finalPrompt: draft } });
  assert.throws(() => store.updateEntity(project.id, saved.id, {
    baseVersion: saved.currentVersion, data: { shotIds: saved.data.shotIds.toReversed() },
  }), /原顺序/);
  assert.throws(() => store.updateEntity(project.id, saved.id, {
    baseVersion: saved.currentVersion, data: { shotSegments: [saved.data.shotIds] },
  }), /由原故事板确定/);

  const run = promisify(execFile);
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=32x18', '-frames:v', '1', join(dataDir, 'frame.png')], { windowsHide: true });
  const sha256 = createHash('sha256').update(await readFile(join(dataDir, 'frame.png'))).digest('hex');
  for (const shot of originalShots.slice(0, 8)) {
    const frame = store.addMedia(project.id, shot.id, { kind: 'image', file: 'frame.png', mime: 'image/png', sha256, baseVersion: shot.currentVersion });
    store.adopt(project.id, shot.id, frame.id);
  }
  const composePath = `/api/projects/${project.id}/storyboards/${saved.id}/compose-image`;
  assert.equal((await post(composePath, { baseVersion: saved.currentVersion })).status, 400);
  const plates = [];
  for (const segmentIndex of [2, 1, 0]) {
    const response = await post(composePath, { baseVersion: saved.currentVersion, segmentIndex });
    assert.equal(response.status, 201, await response.clone().text());
    const { media } = await response.json();
    assert.deepEqual([media.metadata.width, media.metadata.height], [2560, 1440]);
    assert.deepEqual(media.metadata.storyboardSegment, { index: segmentIndex, shotIds: segments[segmentIndex] });
    plates[segmentIndex] = media;
  }
  store.adopt(project.id, saved.id, plates[0].id);
  current = store.getProject(project.id);
  assert.deepEqual(previewSequence(current, 'storyboards').map(({shot, media, plan}) => [shot.id, media.id, plan]), [[saved.id, plates[0].id, 16]]);
  const { referenceMediaIds, bindings } = storyboardVideoReferences(current, store.getEntity(project.id, saved.id));
  assert.deepEqual(referenceMediaIds, plates.map(media => media.id));
  assert.deepEqual(bindings.map(item => item.nodeId), ['141', '142', '143']);
  const preview = videoConfig => studio.generation.prepare({ projectId: project.id, entityId: saved.id, kind: 'video', referenceMediaIds, videoConfig });
  const videoConfig = { ...DEFAULT_VIDEO_CONFIG, aspectRatio: '16:9 (Widescreen)', duration: '16', referenceBindings: bindings };
  const ready = await preview(videoConfig);
  assert.deepEqual(ready.blockers, []);
  assert.match(ready.prompt, /\[Beat 8\]/);
  assert.match((await preview({ ...videoConfig, referenceBindings: bindings.slice(0, 2) })).blockers.join('\n'), /第3张四宫格/);
});

test('an extended composite repacks neighboring grids and skips only an explicitly selected standalone shot', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'studio-storyboard-extension-'));
  const store = new StudioStore({ dataDir });
  t.after(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const project = store.importMarkdown([
    '# 连续镜头续接', '### 场景A：房间', '### 第一场：前行',
    ...Array.from({ length: 18 }, (_, i) => [`#### 镜头 ${i + 5}-A｜动作${i + 1}`, '- **时长**：1s', '- **画面内容**：向前移步。']).flat(),
  ].join('\n'), '连续镜头.md');
  const ids = project.shots.map(shot => shot.id);
  const oldSegments = [ids.slice(0, 4), ids.slice(4, 8), ids.slice(8, 11), ids.slice(11, 12)];
  const sources = oldSegments.map(shotIds => store.createStoryboard(project.id, { shotIds }));
  const versions = entities => Object.fromEntries(entities.map(entity => [entity.id, entity.currentVersion]));
  const firstMerge = store.mergeStoryboards(project.id, { boardIds: sources.map(board => board.id), baseVersions: versions(sources) }).storyboard;
  assert.deepEqual(firstMerge.data.shotSegments, oldSegments);

  const next = store.createStoryboard(project.id, { shotIds: ids.slice(13, 17) });
  const outside = store.createStoryboard(project.id, { shotIds: [ids[17]] });
  const options = { boardIds: [next.id, firstMerge.id], baseVersions: versions([firstMerge, next]) };
  assert.throws(() => store.mergeStoryboards(project.id, { ...options, excludedShotIds: [ids[12]] }), /保留在独立故事板/);
  const independent = store.createStoryboard(project.id, { shotIds: [ids[12]] });
  assert.throws(() => store.mergeStoryboards(project.id, options), /连续镜头/);
  assert.throws(() => store.mergeStoryboards(project.id, { ...options, excludedShotIds: [ids[12], ids[17]] }), /明确指定/);

  const before = store.getProject(project.id);
  const { storyboard, archiveId } = store.mergeStoryboards(project.id, { ...options, excludedShotIds: [ids[12]] });
  const current = store.getProject(project.id);
  const expected = [...oldSegments.slice(0, 2), ids.slice(8, 12), ids.slice(13, 17)];
  assert.deepEqual(storyboard.data.shotSegments, expected);
  assert.deepEqual(storyboard.data.shotIds, expected.flat());
  assert.deepEqual(storyboard.data.excludedShotIds, [ids[12]]);
  assert.deepEqual(current.shots, before.shots);
  assert.equal(storyboard.code, firstMerge.code);
  assert.deepEqual(current.storyboards, [storyboard, outside, independent]);
  assert.deepEqual(current.shotMergeArchives.find(archive => archive.id === archiveId).storyboards, [firstMerge, next]);
  assert.equal(storyboardProblem(current, storyboard.data.shotIds, storyboard.id), '');
  assert.match(formatStoryboardFinalPrompt(current, storyboard), /\[Beat 13\].*top-left panel of <Picture 4>/);
  assert.throws(() => store.updateEntity(project.id, storyboard.id, {
    baseVersion: storyboard.currentVersion, data: { excludedShotIds: [] },
  }), /在合并时确定/);
  const split = { episodeNumber: 1, splitStoryboardId: storyboard.id, baseVersions: versions([...current.shots, storyboard]),
    shots: [], keepShotIds: expected.flat(), storyboards: expected.map((group, i) => ({
      name: `第${i + 1}段`, shotCodes: group.map(id => current.shots.find(shot => shot.id === id).code), data: { imageRequirements: '', videoRequirements: '' },
    })) };
  assert.throws(() => store.replaceShots(project.id, { ...split, keepShotIds: ids }), /完整保留/);
  const result = store.replaceShots(project.id, split);
  assert.deepEqual(result.storyboards.map(board => board.data.shotIds), expected);
  assert.deepEqual(result.storyboards.map(board => board.code), expected.map((_, i) => `${storyboard.code}.${i + 1}`));
  const after = store.getProject(project.id);
  assert.deepEqual(after.shots, current.shots);
  assert.deepEqual(after.storyboards.find(board => board.id === independent.id), independent);
  assert.deepEqual(after.shotMergeArchives.at(-1).storyboards, [storyboard]);
});
