import './workflow.test.mjs';
import './ui.test.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { completeSyntheticSession } from './workflow.test.mjs';
import { exportMarkdown, createSession, requestId, transition } from '../assets/workbench/workflow.mjs';

// 此文件经项目test入口传入根目录；没有根目录时只运行便携的工作流测试。
if (process.env.STORY_IDEA_TEST_PROJECT) {
  const project = path.resolve(process.env.STORY_IDEA_TEST_PROJECT);
  const { createStudio } = await import(pathToFileURL(path.join(project, 'server/main.mjs')));
  const { parseMarkdown } = await import(pathToFileURL(path.join(project, 'server/importer.mjs')));
  test('项目正常静态HTTP→候选包→三选一；不写作品、不调用模型；导出兼容现有parseMarkdown', async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'story-idea-test-'));
    const hash = file => createHash('sha256').update(readFileSync(path.join(project, file))).digest('hex');
    const before = Object.fromEntries(['AGENTS.md', 'server/main.mjs', 'public/app.js', 'public/style.css', 'package.json'].map(f => [f, hash(f)]));
    const studio = createStudio({ dataDir: path.join(temp, 'data'), importExample: false, forgeSeed: false, generationOptions: { codexPath: path.join(temp, 'missing.exe'), getRunningHubKey: () => '' }, llmOptions: { env: {}, fetchImpl: () => { throw new Error('测试禁止模型请求'); } } });
    const server = studio.app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const page = await fetch(`${base}/story-idea-workflow/`); assert.equal(page.status, 200); assert.match(await page.text(), /app\.mjs/);
      for (const file of ['app.mjs', 'workflow.mjs', 'style.css', 'little-red.json']) assert.equal((await fetch(`${base}/story-idea-workflow/${file}`)).status, 200);
      const example = await (await fetch(`${base}/story-idea-workflow/little-red.json`)).json();
      const s = createSession(example.brief, 'http-example');
      const next = transition(s, { type: 'IMPORT', packet: { requestId: requestId(s), stage: 'candidates', content: example.content } });
      assert.equal(next.status, 'awaiting_selection'); assert.equal(next.opening, null);
      assert.equal(studio.store.state().projects.length, 0); assert.equal(studio.forge.list().length, 0);
      const completed = completeSyntheticSession(), markdown = exportMarkdown(completed), parsed = parseMarkdown(markdown, '合成结构测试.md');
      assert.equal(parsed.shots.length, completed.director.shots.length); assert.equal(parsed.storyScenes.length, completed.script.scenes.length); assert.equal(parsed.summaryDuration, 90);
      assert.equal(parsed.assets.filter(a => a.type === 'character').length, 2);
      for (const shot of parsed.shots) for (const field of ['shotSize', 'composition', 'camera', 'action', 'dialogue', 'mood', 'videoPrompt', 'duration', 'transition']) assert.ok(shot.data[field], `导出字段丢失：${field}`);
      assert.ok(!parsed.issues.some(i => /字段缺失|无法解析|时长合计/.test(i.title)));
      for (const [file, previous] of Object.entries(before)) assert.equal(hash(file), previous, `已有文件被改动：${file}`);
    } finally {
      server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); studio.close();
      await rm(temp, { recursive: true, force: true });
    }
  });
}
