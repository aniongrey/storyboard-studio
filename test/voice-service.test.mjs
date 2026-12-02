import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFishAudioService } from '../server/fish-audio.mjs';
import { createMiniMaxAudioService, requestMiniMaxTts } from '../server/minimax-audio.mjs';
import { createVoiceService } from '../server/voice-service.mjs';
import { createStudio } from '../server/main.mjs';

test('旧音色补 Fish provider，保持预设 ID；混合供应商保存与旧客户端兼容', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'studio-voices-'));
  try {
    await mkdir(path.join(temp, 'settings'));
    const legacy = { id: 'voice_old', name: '原旁白', voiceId: 'fish_voice_id' };
    await writeFile(path.join(temp, 'settings', 'fish-audio.json'), JSON.stringify({ voicePresets: [legacy] }));
    const fish = createFishAudioService({ dataDir: temp, env: {} });
    const minimax = createMiniMaxAudioService({ dataDir: temp, env: {} });
    const service = createVoiceService({ fish, minimax });
    assert.deepEqual(service.publicState().voicePresets, [{ ...legacy, provider: 'fish' }]);
    const next = [{ ...legacy }, { id: 'voice_mini', name: 'MiniMax', voiceId: 'Chinese (Mandarin)_Lyrical_Voice', provider: 'minimax' }];
    const saved = service.save({ voicePresets: next });
    assert.equal(saved.voicePresets[0].id, legacy.id);
    assert.equal(saved.voicePresets[0].provider, 'fish');
    assert.equal(saved.voicePresets[1].provider, 'minimax');
    const withoutProvider = saved.voicePresets.map(({ provider, ...preset }) => preset);
    assert.equal(fish.save({ voicePresets: withoutProvider }).voicePresets[1].provider, 'minimax');
    service.saveFishSettings({ voicePresets: [{ ...legacy, name: '旧页面改名' }] });
    assert.equal(service.fishState().voicePresets.length, 1);
    assert.equal(service.publicState().voicePresets.find(preset => preset.id === 'voice_mini').provider, 'minimax');
    service.saveFishSettings({ voicePresets: [{ ...legacy, name: '旧页面再次改名' }, { ...next[1], name: '误改 MiniMax', provider: undefined }] });
    assert.equal(service.publicState().voicePresets.find(preset => preset.id === 'voice_mini').name, 'MiniMax');
    const beforeFailure = service.publicState().voicePresets;
    assert.throws(() => service.save({ voicePresets: [], provider: 'minimax', model: 'bad-model' }), /分别保存/);
    assert.deepEqual(service.publicState().voicePresets, beforeFailure);
    assert.throws(() => service.save({ voicePresets: [{ ...next[1], provider: 'unknown' }] }), /未知/);
    assert.throws(() => service.save({ voicePresets: [{ ...next[1], voiceId: 'x\ny' }] }), /不合法/);
    assert.throws(() => service.save(null), /必须是对象/);
    assert.equal((await readFile(fish.paths.settingsFile, 'utf8')).includes('minimax'), true);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('供应商从预设解析，跨供应商同 voiceId 互不混用，冲突请求不发送', async () => {
  const calls = [];
  const presets = [{ id: 'voice_fish', voiceId: 'same_voice_id', provider: 'fish' }, { id: 'voice_mini', voiceId: 'same_voice_id', provider: 'minimax' }];
  const fish = { publicState: () => ({ voicePresets: presets }), synthesize: async input => calls.push(['fish', input]) };
  const minimax = { publicState: () => ({}), synthesize: async input => calls.push(['minimax', input]) };
  const service = createVoiceService({ fish, minimax });
  await service.synthesize({ text: '原台词。', voicePresetId: 'voice_mini' });
  await service.synthesize({ text: '原台词。', voicePresetId: 'voice_fish' });
  assert.deepEqual(calls.map(call => call[0]), ['minimax', 'fish']);
  assert.equal(calls[0][1].voiceId, 'same_voice_id');
  assert.equal(calls[1][1].referenceId, 'same_voice_id');
  await assert.rejects(service.synthesize({ text: '原台词。', voicePresetId: 'voice_mini', provider: 'fish' }), /不匹配/);
  await assert.rejects(service.synthesize({ text: '原台词。', voicePresetId: 'missing' }), /不存在/);
  await assert.rejects(service.synthesize({ text: '原台词。', provider: 'bad', voiceId: 'same_voice_id' }), /未知/);
  await assert.rejects(service.synthesize({ text: '原台词。', provider: 'fish', voiceId: 'same_voice_id', format: 'bad' }), /音频格式/);
  await assert.rejects(service.synthesize(null), error => error.status === 400);
  await assert.rejects(service.synthesize([]), error => error.status === 400);
  assert.equal(calls.length, 2);
});

test('MiniMax 按官方 nonstream hex 协议发送原文并解码原生 MP3，支持超过 8000 字', async () => {
  const text = '字'.repeat(9000);
  const audio = Buffer.from('ID3-native-audio');
  const result = await requestMiniMaxTts({ text, voiceId: 'Chinese (Mandarin)_Lyrical_Voice', apiKey: 'test-only-key', fetchImpl: async (url, options) => {
    assert.equal(url, 'https://api.minimax.cn/v1/t2a_v2');
    assert.equal(options.headers.Authorization, 'Bearer test-only-key');
    const request = JSON.parse(options.body);
    assert.deepEqual(request, { model: 'speech-2.8-hd', text, stream: false, output_format: 'hex', voice_setting: { voice_id: 'Chinese (Mandarin)_Lyrical_Voice', speed: 1, vol: 1, pitch: 0 }, audio_setting: { sample_rate: 32000, bitrate: 128000, format: 'mp3', channel: 1 }, language_boost: 'auto' });
    return Response.json({ base_resp: { status_code: 0 }, data: { audio: audio.toString('hex') } });
  } });
  assert.deepEqual(result.audio, audio);
  assert.equal(result.contentType, 'audio/mpeg');
  assert.equal(result.size, audio.length);
});

test('MiniMax 严格拒绝错误状态/无效 hex，鉴权、网络错误不回显密钥或供应商正文', async () => {
  const input = { text: '台词', voiceId: 'voice-id', apiKey: 'test-secret-never-return' };
  for (const payload of [{ base_resp: { status_code: 1004, status_msg: input.apiKey } }, { base_resp: { status_code: 0 }, data: { audio: 'a' } }, { base_resp: { status_code: 0 }, data: { audio: 'gg00' } }, { base_resp: { status_code: 0 }, data: null }, {}]) {
    await assert.rejects(requestMiniMaxTts({ ...input, fetchImpl: async () => Response.json(payload) }), error => !error.message.includes(input.apiKey));
  }
  await assert.rejects(requestMiniMaxTts({ ...input, fetchImpl: async () => new Response(input.apiKey, { status: 401 }) }), error => error.status === 409 && !error.message.includes(input.apiKey));
  await assert.rejects(requestMiniMaxTts({ ...input, fetchImpl: async () => { throw new Error(input.apiKey); } }), error => !error.message.includes(input.apiKey));
  await assert.rejects(requestMiniMaxTts({ ...input, text: '字'.repeat(10001) }), /10,000/);
  await assert.rejects(requestMiniMaxTts({ ...input, apiKey: '' }), /未配置/);
});

test('MiniMax 情绪随模型发布并原样下传；自动省略，无效值和 Fish 情绪在发送前拒绝', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'studio-voice-emotions-'));
  const requests = [];
  const fishRequests = [];
  try {
    const minimax = createMiniMaxAudioService({ dataDir: temp, env: { MINIMAX_API_KEY: 'test-only-key' }, fetchImpl: async (url, options) => {
      requests.push(JSON.parse(options.body));
      return Response.json({ base_resp: { status_code: 0 }, data: { audio: Buffer.from('ID3-native-audio').toString('hex') } });
    } });
    const service = createVoiceService({ minimax, fish: { publicState: () => ({ voicePresets: [] }), synthesize: async input => fishRequests.push(input) } });
    assert.deepEqual(service.publicState().providers.minimax.emotions.map(item => item.id), ['happy', 'sad', 'angry', 'fearful', 'disgusted', 'surprised', 'calm']);
    assert.equal(service.publicState().providers.minimax.emotions.find(item => item.id === 'angry').label, '愤怒');
    const input = { text: '哼，才不是特意等你的。', provider: 'minimax', voiceId: 'Chinese (Mandarin)_Lyrical_Voice' };
    await service.synthesize({ ...input, emotion: 'angry' });
    await service.synthesize(input);
    await service.synthesize({ ...input, emotion: '' });
    assert.equal(requests[0].voice_setting.emotion, 'angry');
    assert.equal(requests[0].text, input.text);
    assert.equal(Object.hasOwn(requests[1].voice_setting, 'emotion'), false);
    assert.equal(Object.hasOwn(requests[2].voice_setting, 'emotion'), false);
    for (const emotion of ['whisper', 'fluent', 'auto', '傲娇', null, 0, true, {}]) {
      await assert.rejects(service.synthesize({ ...input, emotion }), error => error.status === 400);
    }
    assert.equal(requests.length, 3);
    for (const model of ['speech-2.6-hd', 'speech-2.6-turbo']) {
      const saved = minimax.save({ model });
      assert.deepEqual(saved.emotions.slice(-2), [{ id: 'fluent', label: '生动' }, { id: 'whisper', label: '低语' }]);
      for (const emotion of ['fluent', 'whisper']) await service.synthesize({ ...input, emotion });
    }
    assert.deepEqual(requests.slice(3).map(request => request.voice_setting.emotion), ['fluent', 'whisper', 'fluent', 'whisper']);
    await assert.rejects(service.synthesize({ ...input, provider: 'fish', voiceId: 'fish_voice_id', emotion: 'angry' }), /不能用于 Fish/);
    assert.equal(fishRequests.length, 0);
    await service.synthesize({ ...input, provider: 'fish', voiceId: 'fish_voice_id', emotion: '' });
    assert.equal(Object.hasOwn(fishRequests[0], 'emotion'), false);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('统一语音 HTTP 路由保护设置、保持旧 Fish API、按供应商返回原生音频', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'studio-voice-http-'));
  const fishAudio = Buffer.from('ID3-fish-result');
  const miniAudio = Buffer.from('ID3-minimax-result');
  const doubaoRequests = [];
  const studio = createStudio({ dataDir: temp, importExample: false, forgeSeed: false,
    generationOptions: { inspectCodexImpl: async () => ({}), getRunningHubKey: () => '' },
    voiceOptions: { fish: { env: {}, requestImpl: async () => ({ audio: fishAudio, size: fishAudio.length, contentType: 'audio/mpeg' }) }, minimax: { env: { MINIMAX_API_KEY: 'test-only-key' }, fetchImpl: async () => Response.json({ base_resp: { status_code: 0 }, data: { audio: miniAudio.toString('hex') } }) },
      doubao: { env: { DOUBAO_API_KEY: 'test-only-key' }, fetchImpl: async (_url, options) => {
        doubaoRequests.push(JSON.parse(options.body).req_params);
        return new Response(`${JSON.stringify({ code: 0, data: Buffer.from('ID3-doubao-result').toString('base64') })}\n{"code":20000000}\n`);
      } } } });
  const server = studio.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const state = await (await fetch(`${base}/api/state`)).json();
    assert.equal(state.voiceProviders.minimax.configured, true);
    assert.equal(JSON.stringify(state).includes('test-only-key'), false);
    const headers = { 'Content-Type': 'application/json', 'X-Studio-Token': state.csrfToken };
    assert.equal((await fetch(`${base}/api/voice/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
    const presets = [{ id: 'voice_fish', name: 'Fish', voiceId: 'test-fish-id' }, { id: 'voice_mini', name: 'MiniMax', voiceId: 'Chinese (Mandarin)_Lyrical_Voice', provider: 'minimax' }];
    let response = await fetch(`${base}/api/voice/settings`, { method: 'POST', headers, body: JSON.stringify({ voicePresets: presets }) });
    assert.equal(response.status, 200, await response.clone().text());
    const saved = await response.json();
    assert.equal(saved.voicePresets[0].provider, 'fish');
    assert.equal(saved.providers.minimax.model, 'speech-2.8-hd');
    for (const [voicePresetId, expected] of [['voice_fish', fishAudio], ['voice_mini', miniAudio]]) {
      response = await fetch(`${base}/api/voice/synthesize`, { method: 'POST', headers, body: JSON.stringify({ text: '台词', voicePresetId, download: true }) });
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
    }
    response = await fetch(`${base}/api/voice/synthesize`, { method: 'POST', headers, body: JSON.stringify({
      text: '[生气]这里写台词', provider: 'doubao', voiceId: 'test-doubao-id', interpretEmotionTag: true, download: true
    }) });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'ID3-doubao-result');
    assert.equal(doubaoRequests[0].text, '<cot text=生气>这里写台词</cot>');
    assert.equal(doubaoRequests[0].model, 'seed-tts-2.0-expressive');
    assert.equal((await (await fetch(`${base}/api/fish-audio/state`)).json()).voicePresets.length, 1);
    response = await fetch(`${base}/api/fish-audio/settings`, { method: 'POST', headers, body: JSON.stringify({ voicePresets: [presets[0]] }) });
    assert.equal(response.status, 200);
    assert.equal((await (await fetch(`${base}/api/voice/state`)).json()).voicePresets.length, 2);
    response = await fetch(`${base}/api/fish-audio/synthesize`, { method: 'POST', headers, body: JSON.stringify({ text: '台词', referenceId: 'test-fish-id', download: true }) });
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fishAudio);
    response = await fetch(`${base}/api/voice/settings`, { method: 'POST', headers, body: JSON.stringify({ provider: 'minimax', model: 'speech-2.8-turbo' }) });
    assert.equal((await response.json()).providers.minimax.model, 'speech-2.8-turbo');
    assert.equal((await readFile(path.join(temp, 'settings', 'minimax.json'), 'utf8')).includes('test-only-key'), false);
    const presetUrl = `${base}/api/voice/presets/voice_fish`;
    assert.equal((await fetch(presetUrl, { method: 'DELETE' })).status, 403);
    for (let attempt = 0; attempt < 2; attempt++) {
      response = await fetch(presetUrl, { method: 'DELETE', headers });
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).voicePresets.map(preset => preset.id), ['voice_mini']);
    }
  } finally { await new Promise(resolve => server.close(resolve)); studio.close(); await rm(temp, { recursive: true, force: true }); }
});
