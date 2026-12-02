import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createStudio } from '../server/main.mjs';

test('image detachment rejects adopted, stale, active, foreign and non-image media and preserves history', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'studio-image-removal-'));
  const studio = createStudio({ dataDir, importExample: false, forgeSeed: false,
    generationOptions: { getRunningHubKey: () => '', inspectCodexImpl: async () => ({}) } });
  const text = '# 图片清理\n### 场景A：家\n### 第一场：开门\n#### 镜头 01-A｜开门\n- **时长**：3s\n- **AI视频提示词**：开门。';
  const project = studio.store.importMarkdown(text, '图片清理.md');
  const other = studio.store.importMarkdown(text.replace('图片清理', '其他作品'), '其他作品.md');
  const owner = project.shots[0];
  const add = (projectId, entity, id, kind = 'image') => studio.store.addMedia(projectId, entity.id, {
    id, kind, file: `${id}.png`, baseVersion: entity.currentVersion });
  const old = add(project.id, owner, 'old-image');
  const current = add(project.id, owner, 'current-image');
  const audio = add(project.id, owner, 'audio', 'audio');
  const video = add(project.id, owner, 'video', 'video');
  const foreign = add(other.id, other.shots[0], 'foreign');
  studio.store.adopt(project.id, owner.id, current.id);
  const before = studio.store.getProject(project.id), otherBefore = studio.store.getProject(other.id);
  const job = studio.store.createJob({ projectId: project.id, entityId: owner.id, kind: 'image', status: 'ready', snapshot: { referenceMediaIds: [old.id] } });
  const server = studio.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'Content-Type': 'application/json', 'X-Studio-Token': studio.csrfToken };
  const body = { mediaIds: [old.id], baseUpdatedAt: before.updatedAt };
  const post = (data, requestHeaders = headers) => fetch(`${base}/api/projects/${project.id}/detach-image-media`, {
    method: 'POST', headers: requestHeaders, body: JSON.stringify(data) });
  try {
    assert.equal((await post(body, { 'Content-Type': 'application/json' })).status, 403);
    assert.equal((await post({ ...body, baseUpdatedAt: 'stale' })).status, 409);
    assert.equal((await post({ ...body, mediaIds: [] })).status, 400);
    for (const id of ['missing', current.id, audio.id, video.id, foreign.id]) {
      assert.equal((await post({ ...body, mediaIds: [old.id, id] })).status, 409);
      assert.deepEqual(studio.store.getProject(project.id), before);
    }
    const active = studio.store.createJob({ projectId: project.id, entityId: owner.id, kind: 'image', status: 'awaiting_delivery', snapshot: {} });
    assert.equal((await post(body)).status, 409);
    studio.store.updateJob(active.id, { status: 'cancelled' });
    const response = await post(body);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual((await response.json()).removed.map(media => media.id), [old.id]);
    const after = studio.store.getProject(project.id), expected = structuredClone(before);
    expected.shots[0].media = expected.shots[0].media.filter(media => media.id !== old.id);
    expected.updatedAt = after.updatedAt;
    assert.deepEqual(after, expected);
    assert.deepEqual(studio.store.getProject(other.id), otherBefore);
    assert.deepEqual(studio.store.state(project.id).jobs.find(item => item.id === job.id), job);
    assert.equal(studio.store.getEntity(project.id, owner.id).adoptedMediaIds.image, current.id);
  } finally {
    await new Promise(resolve => server.close(resolve));
    studio.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
