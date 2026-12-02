import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFishAudioService } from '../server/fish-audio.mjs';
import { createMiniMaxAudioService } from '../server/minimax-audio.mjs';
import { createVoiceService } from '../server/voice-service.mjs';
import { VOICE_PREVIEW_TEXT } from '../server/voice-previews.mjs';
import { createStudio } from '../server/main.mjs';
import { sniffMedia } from '../server/media.mjs';

const mp3 = Buffer.from(`ID3${'native-audio-'.repeat(12)}`);
const wav = Buffer.concat([Buffer.from('RIFF0000WAVE'), Buffer.alloc(140)]);
const validate = async file => ({ ...sniffMedia(await readFile(file)), duration: 1, sampleRate: 32000, channels: 1 });
const preset = { id: 'voice_test', name: '测试音色', provider: 'fish', voiceId: 'same_voice_id', note: '保留备注' };
const result = audio => ({ audio, size: audio.length, contentType: 'audio/mpeg' });

function fixture(dataDir, requestImpl = async () => result(mp3)) {
  const fish = createFishAudioService({ dataDir, env: {}, requestImpl });
  const minimax = createMiniMaxAudioService({ dataDir, env: { MINIMAX_API_KEY: 'test-only-key' }, fetchImpl: async (url, options) => {
    assert.equal(JSON.parse(options.body).voice_setting.emotion, 'calm');
    return Response.json({ base_resp: { status_code: 0 }, data: { audio: mp3.toString('hex') } });
  } });
  return createVoiceService({ fish, minimax, dataDir, previewOptions: { validateMediaImpl: validate } });
}

test('全库设置不付费；新增自动生成持久样音、身份去重且删除预设保留样音', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'studio-voice-local-'));
  const calls = [];
  try {
    const service = fixture(temp, async input => { calls.push(input); return result(mp3); });
    assert.equal(service.save({ voicePresets: [preset] }).voicePresets[0].preview.status, 'missing');
    assert.equal(calls.length, 0);
    const created = await service.createPreset(preset);
    assert.equal(created.preset.preview.status, 'ready');
    assert.match(created.preset.preview.url, /^\/api\/voice\/presets\/voice_test\/preview\?v=[a-f0-9]{64}$/);
    assert.equal(calls[0].text, `[calm and even] ${VOICE_PREVIEW_TEXT}`);
    assert.equal(created.preset.preview.text, VOICE_PREVIEW_TEXT);
    assert.equal(created.preset.preview.actualText, calls[0].text);
    assert.equal(Object.hasOwn(calls[0], 'emotion'), false);
    const duplicate = await service.createPreset({ ...preset, id: 'voice_other', name: '重复添加' });
    assert.equal(duplicate.preset.id, preset.id);
    await service.generatePreview(preset.id);
    assert.equal(calls.length, 1);
    const mini = await service.createPreset({ ...preset, id: 'voice_mini', provider: 'minimax' });
    assert.equal(mini.preset.preview.status, 'ready');
    assert.equal(mini.preset.preview.emotion, 'calm');
    assert.equal((await readdir(path.join(temp, 'voice-previews'))).length, 2);
    service.save({ voicePresets: [] });
    const restored = await service.createPreset({ ...preset, id: 'voice_restored' });
    assert.equal(restored.preset.preview.status, 'ready');
    assert.equal(calls.length, 1);
    assert.equal((await readdir(temp)).includes('projects'), false);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('同一身份的并发创建只发送一次；重启时未完成请求显示unknown并禁止重复提交', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'studio-voice-parallel-'));
  let finish;
  let calls = 0;
  const gate = new Promise(resolve => { finish = resolve; });
  try {
    const service = fixture(temp, async () => { calls++; return gate; });
    const first = service.createPreset(preset);
    const second = service.createPreset({ ...preset, id: 'voice_duplicate' });
    assert.equal(calls, 1);
    assert.equal(service.publicState().voicePresets[0].preview.status, 'generating');
    const restarted = fixture(temp, async () => { throw new Error('must not send again'); });
    assert.equal(restarted.publicState().voicePresets[0].preview.status, 'submission_unknown');
    assert.equal((await restarted.generatePreview(preset.id)).preset.preview.status, 'submission_unknown');
    finish(result(mp3));
    const completed = await Promise.all([first, second]);
    assert.equal(completed[0].preset.preview.status, 'ready');
    assert.equal(completed[1].preset.id, preset.id);
    assert.equal(calls, 1);
  } finally { finish(result(mp3)); await rm(temp, { recursive: true, force: true }); }
});

test('已有请求或样音但索引丢失时不当作missing再次收费', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'studio-voice-index-'));
  let calls = 0;
  try {
    const service = fixture(temp, async () => { calls++; return result(mp3); });
    await service.createPreset(preset);
    const folder = path.join(temp, 'voice-previews', (await readdir(path.join(temp, 'voice-previews')))[0]);
    await rm(path.join(folder, 'preview.json'));
    assert.equal(service.publicState().voicePresets[0].preview.status, 'submission_unknown');
    await service.generatePreview(preset.id);
    await fixture(temp, async () => { throw new Error('must not resubmit'); }).createPreset(preset);
    assert.equal(calls, 1);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('失败与超时状态持久化且不重复收费；安全错误不记录供应商原文或密钥', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'studio-voice-failed-'));
  let calls = 0;
  try {
    const service = fixture(temp, async () => { calls++; throw Object.assign(new Error('never-return-this-secret'), { status: 409, code: 'FISH_PROVIDER_ERROR', providerStatus: 401 }); });
    const failed = await service.createPreset(preset);
    assert.equal(failed.preset.preview.status, 'failed');
    assert.equal(failed.preset.preview.code, 'FISH_PROVIDER_ERROR');
    assert.equal(failed.preset.preview.providerStatus, 401);
    await service.createPreset(preset);
    await service.generatePreview(preset.id);
    assert.equal(calls, 1);
    const folder = path.join(temp, 'voice-previews', (await readdir(path.join(temp, 'voice-previews')))[0]);
    const record = await readFile(path.join(folder, 'preview.json'), 'utf8');
    assert.equal(record.includes('never-return-this-secret'), false);
    assert.equal(record.includes('apiKey'), false);
    assert.equal(fixture(temp).publicState().voicePresets[0].preview.status, 'failed');
    const timeout = fixture(temp, async () => { calls++; throw Object.assign(new Error('timeout'), { status: 502, code: 'FISH_TIMEOUT' }); });
    const unknown = await timeout.createPreset({ ...preset, id: 'voice_timeout', voiceId: 'timeout_voice_id' });
    assert.equal(unknown.preset.preview.status, 'submission_unknown');
    await timeout.generatePreview('voice_timeout');
    assert.equal(calls, 2);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('导入MP3/WAV保留真实文字与未知历史模型、拒绝路径URL及伪造媒体；已有样音复用', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'studio-voice-import-'));
  try {
    const service = fixture(temp, async () => { throw new Error('import must not synthesize'); });
    service.save({ voicePresets: [preset, { ...preset, id: 'voice_mini', provider: 'minimax' }] });
    const imported = await service.importPreview(preset.id, { audioBase64: wav.toString('base64'), text: '[earnest] 原台词。', emotion: 'earnest' });
    assert.equal(imported.preset.preview.status, 'ready');
    assert.equal(imported.preset.preview.model, 'unknown');
    assert.equal(imported.preset.preview.actualText, '[earnest] 原台词。');
    assert.equal(imported.preset.preview.emotion, 'earnest');
    const reused = await service.importPreview(preset.id, { audioBase64: mp3.toString('base64'), text: '另一段。', model: 'drama-3' });
    assert.equal(reused.preset.preview.url, imported.preset.preview.url);
    const second = await service.importPreview('voice_mini', { audioBase64: mp3.toString('base64'), text: '原版自动。', model: 'speech-2.8-hd' });
    assert.equal(second.preset.preview.emotion, '');
    for (const invalid of [{ path: 'C:\\Windows\\secret.mp3' }, { url: 'https://remote.invalid/audio.mp3' }, { audioBase64: '!!' }, { audioBase64: Buffer.from('not audio').toString('base64'), text: '原文', model: 'drama-3' }]) {
      await assert.rejects(service.importPreview('voice_mini', invalid), error => error.status === 400);
    }
    const restored = fixture(temp).publicState();
    assert.equal(restored.voicePresets.every(item => item.preview.status === 'ready'), true);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('本地样音HTTP只读播放支持Range，导入受CSRF保护且不接受伪造文件引用', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'studio-voice-range-'));
  const studio = createStudio({ dataDir: temp, importExample: false, forgeSeed: false,
    generationOptions: { inspectCodexImpl: async () => ({}), getRunningHubKey: () => '' },
    voiceOptions: { fish: { env: {}, requestImpl: async () => { throw new Error('no paid request'); } }, minimax: { env: {} }, preview: { validateMediaImpl: validate } } });
  const server = studio.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const initial = await (await fetch(`${base}/api/state`)).json();
    const headers = { 'Content-Type': 'application/json', 'X-Studio-Token': initial.csrfToken };
    let response = await fetch(`${base}/api/voice/settings`, { method: 'POST', headers, body: JSON.stringify({ voicePresets: [{ ...preset, preview: { status: 'ready', url: 'file:///secret.mp3' } }] }) });
    assert.equal((await response.json()).voicePresets[0].preview.status, 'missing');
    const importUrl = `${base}/api/voice/presets/${preset.id}/preview/import`;
    assert.equal((await fetch(importUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
    response = await fetch(importUrl, { method: 'POST', headers, body: JSON.stringify({ audioBase64: wav.toString('base64'), text: '本地原生样音。', model: 'unknown' }) });
    assert.equal(response.status, 200, await response.clone().text());
    const saved = await response.json();
    assert.equal(saved.preset.preview.status, 'ready');
    const audioUrl = `${base}${saved.preset.preview.url}`;
    response = await fetch(audioUrl, { headers: { Range: 'bytes=4-9' } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-type'), 'audio/wav');
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.equal(response.headers.get('content-range'), `bytes 4-9/${wav.length}`);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), wav.subarray(4, 10));
    response = await fetch(audioUrl);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), wav);
    response = await fetch(audioUrl, { headers: { Range: 'bytes=99999-' } });
    assert.equal(response.status, 416);
    assert.equal((await (await fetch(`${base}/api/state`)).json()).voicePresets[0].preview.status, 'ready');
    response = await fetch(`${base}/api/voice/presets`, { method: 'POST', headers, body: JSON.stringify(preset) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).preset.preview.status, 'ready');
  } finally { await new Promise(resolve => server.close(resolve)); studio.close(); await rm(temp, { recursive: true, force: true }); }
});
