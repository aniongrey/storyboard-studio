import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createStudio } from '../server/main.mjs';

test('retain characters uses version guards, archives other content and keeps character edits, media and other projects intact', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'studio-retain-characters-'));
  const studio = createStudio({ dataDir, importExample: false, forgeSeed: false,
    generationOptions: { getRunningHubKey: () => '', getRunningHubKeys: async () => [] } });
  const server = studio.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const source = await readFile(new URL('../examples/奶油变心后_分镜提示词.md', import.meta.url), 'utf8');
    const imported = studio.store.importMarkdown(source, '原稿.md');
    const other = studio.store.importMarkdown(source.replace(imported.title, '其他作品'), '其他.md', { asNewProject: true });
    const character = imported.assets.find(asset => asset.type === 'character');
    studio.store.updateEntity(imported.id, character.id, { baseVersion: character.currentVersion, data: { description: '保留手工角色设定', voicePresetId: 'existing-voice' } });
    const updatedCharacter = studio.store.getEntity(imported.id, character.id);
    const board = studio.store.createStoryboard(imported.id, { shotIds: [imported.shots[0].id] });
    const location = imported.assets.find(asset => asset.type === 'location');
    const media = [];
    for (const entity of [updatedCharacter, imported.shots[0], board, location]) {
      const file = `${entity.id}.png`;
      await writeFile(path.join(dataDir, file), 'original-media');
      const item = studio.store.addMedia(imported.id, entity.id, { kind: 'image', mime: 'image/png', file, baseVersion: entity.currentVersion });
      studio.store.adopt(imported.id, entity.id, item.id);
      media.push(item);
    }
    studio.store.addEpisode(imported.id, 2, '待删除集名');
    studio.store.saveSourceAnnotations(imported.id, { episodeNumber: 1, baseVersion: null, videoPath: 'source.mp4', marks: [] });
    const keptJob = studio.store.createJob({ projectId: imported.id, entityId: character.id, kind: 'image', status: 'ready', snapshot: {} });
    const activeJob = studio.store.createJob({ projectId: imported.id, entityId: board.id, kind: 'video', status: 'running', snapshot: { prompt: '原始快照' } });
    const passiveJob = studio.store.createJob({ projectId: imported.id, entityId: imported.shots[0].id, kind: 'image', status: 'awaiting_delivery', snapshot: { prompt: '待交付快照' } });
    const before = studio.store.getProject(imported.id);
    const state = await (await fetch(`${base}/api/state?workspace=1&projectId=${imported.id}`)).json();
    const headers = { 'Content-Type': 'application/json', 'X-Studio-Token': state.csrfToken };
    const url = `${base}/api/projects/${imported.id}/retain-characters`;
    const body = JSON.stringify({ baseVersion: before.versions.at(-1).id, baseUpdatedAt: before.updatedAt });
    assert.equal((await fetch(url, { method: 'POST', body, headers: { 'Content-Type': 'application/json' } })).status, 403);
    for (const invalid of [{}, { baseVersion: 'stale', baseUpdatedAt: before.updatedAt }, { baseVersion: before.versions.at(-1).id, baseUpdatedAt: 'stale' }]) {
      assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify(invalid) })).status, 409);
    }
    assert.equal((await fetch(url, { method: 'POST', headers, body })).status, 409);
    assert.deepEqual(studio.store.getProject(imported.id), before);
    const readyJob = studio.store.updateJob(activeJob.id, { status: 'ready' });
    const run = studio.store.createAutoRun({ id: 'retain-test-run', projectId: imported.id, status: 'paused', items: [{ entityId: board.id, status: 'ready' }] });
    assert.equal((await fetch(url, { method: 'POST', headers, body })).status, 409);
    studio.store.updateAutoRun(run.id, { status: 'completed' });
    const response = await fetch(url, { method: 'POST', headers, body });
    assert.equal(response.status, 200, await response.clone().text());
    const { project: after, archive } = await response.json();
    assert.deepEqual(after.assets, before.assets.filter(asset => asset.type === 'character'));
    assert.deepEqual(archive.assets, before.assets.filter(asset => asset.type !== 'character'));
    for (const field of ['shots', 'storyboards', 'storyScenes', 'source', 'sourceAnnotations', 'episodes', 'episodeNames', 'issues', 'style', 'targetDuration', 'agentInstructions']) assert.deepEqual(archive[field], before[field]);
    for (const field of ['shots', 'storyboards', 'storyScenes', 'appendedSources', 'issues']) assert.deepEqual(after[field], []);
    assert.deepEqual(after.episodes, [1]);
    assert.deepEqual(after.sourceAnnotations, {});
    assert.deepEqual(after.episodeNames, {});
    assert.equal(after.source.text, '');
    assert.equal(after.style, '');
    assert.equal(after.targetDuration, '');
    assert.equal(after.summaryDuration, 0);
    assert.deepEqual(after.versions.slice(0, -1), before.versions);
    assert.deepEqual(archive.jobs, [readyJob, passiveJob]);
    assert.equal(archive.autoRuns[0].status, 'completed');
    assert.deepEqual(studio.store.state(imported.id).jobs, [keptJob]);
    assert.deepEqual(studio.store.state(imported.id).autoRuns, []);
    assert.deepEqual(studio.store.getProject(other.id), other);
    assert.equal(await readFile(path.join(dataDir, before.source.file), 'utf8'), source);
    for (const item of media) {
      assert.equal(await readFile(path.join(dataDir, item.file), 'utf8'), 'original-media');
      assert.equal(await (await fetch(`${base}/api/media/${item.id}`)).text(), 'original-media');
    }
    assert.deepEqual(studio.store.getEntity(imported.id, board.id), before.storyboards[0]);
    assert.equal((await fetch(url, { method: 'POST', headers, body })).status, 409);
  } finally {
    await new Promise(resolve => server.close(resolve));
    studio.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
