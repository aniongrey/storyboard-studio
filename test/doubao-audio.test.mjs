import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStudio } from '../server/main.mjs';
import { createDoubaoAudioService, requestDoubaoTts, requestDoubaoClone, requestDoubaoVoice, DOUBAO_CLONE_MAX_BYTES } from '../server/doubao-audio.mjs';
import { createVoiceService } from '../server/voice-service.mjs';
import { createFishAudioService } from '../server/fish-audio.mjs';
import { createMiniMaxAudioService } from '../server/minimax-audio.mjs';
import { sniffMedia } from '../server/media.mjs';
import { VOICE_PREVIEW_TEXT } from '../server/voice-previews.mjs';

const audio = Buffer.from(`ID3${'native-doubao-audio'.repeat(10)}`), key = 'test-only-doubao-key';
const input = { text: '这是原台词。', voiceId: 'studio_test_voice', apiKey: key };
const lines = (...items) => items.map(item => JSON.stringify(item)).join('\n');
const stream = text => new Response(new ReadableStream({ start(controller) {
  const bytes = new TextEncoder().encode(text);
  for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
  controller.close();
} }));
const ttsResponse = () => stream(lines({ code: 0, data: audio.subarray(0, 20).toString('base64') }, { code: 0, sentence: { text: '字幕' } }, { code: 0, data: audio.subarray(20).toString('base64') }, { code: 20000000 }));
const cloneResponse = voiceId => Response.json({ speaker_id: voiceId, status: 2, available_training_times: 15, speaker_status: [{ model_type: 5, demo_audio: 'https://x.bytespeech.com/demo.mp3' }] });
const validate = async file => ({ ...sniffMedia(await readFile(file)), duration: 1 });

test('注册HTTP核对采用/baseVersion，保留音频与绑定历史，下载重试不重注册或正式合成', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'studio-doubao-http-'));
  let cloneCalls = 0, demoCalls = 0, allowDemo = false;
  const studio = createStudio({ dataDir: temp, importExample: false, forgeSeed: false,
    generationOptions: { inspectCodexImpl: async () => ({}), getRunningHubKey: () => '' },
    voiceOptions: { doubao: { env: { DOUBAO_API_KEY: key }, fetchImpl: async (url, options) => {
      if (String(url).endsWith('/get_voice')) return Response.json({ status: 0 });
      if (String(url).endsWith('/voice_clone')) { cloneCalls++; return cloneResponse(JSON.parse(options.body).custom_speaker_id); }
      assert.equal(String(url), 'https://x.bytespeech.com/demo.mp3');
      assert.equal(options.headers, undefined);
      demoCalls++; if (!allowDemo) throw new Error('download unavailable');
      return new Response(audio);
    } }, preview: { validateMediaImpl: validate } } });
  const project = studio.store.importMarkdown('# 注册测试\n\n## 角色\n\n### 角色1：石头哥哥\n- 设定：原设定', 'test.md');
  const entity = project.assets.find(item => item.type === 'character');
  await writeFile(join(temp, 'sample.mp3'), audio);
  const media = studio.store.addMedia(project.id, entity.id, { id: 'media_test_audio', kind: 'audio', file: 'sample.mp3', mime: 'audio/mpeg', baseVersion: entity.currentVersion });
  studio.store.adopt(project.id, entity.id, media.id);
  const server = studio.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`, headers = { 'Content-Type': 'application/json', 'X-Studio-Token': studio.csrfToken };
  const body = { projectId: project.id, entityId: entity.id, baseVersion: studio.store.getEntity(project.id, entity.id).currentVersion, mediaId: media.id };
  const post = (payload, requestHeaders = headers) => fetch(`${base}/api/voice/doubao/clones`, { method: 'POST', headers: requestHeaders, body: JSON.stringify(payload) });
  try {
    assert.equal((await post(body, { 'Content-Type': 'application/json' })).status, 403);
    assert.equal((await post({ ...body, baseVersion: 'stale' })).status, 409);
    assert.equal((await post({ ...body, mediaId: 'other' })).status, 409);
    assert.equal(cloneCalls, 0);
    const response = await post(body);
    assert.equal(response.status, 200, await response.clone().text());
    const first = await response.json();
    assert.equal(first.registration.status, 'ready');
    assert.equal(first.preset.provider, 'doubao');
    assert.equal(first.preset.preview.status, 'missing');
    assert.match(first.deliveryError, /下载未完成/);
    assert.equal(first.entity.data.voicePresetId, first.preset.id);
    assert.equal(first.entity.adoptedMediaIds.audio, media.id);
    assert.equal(first.entity.versions.at(-2).data.voicePresetId, entity.data.voicePresetId);
    assert.notEqual(first.entity.currentVersion, body.baseVersion);
    allowDemo = true;
    const second = await (await post({ ...body, baseVersion: first.entity.currentVersion })).json();
    assert.equal(second.preset.preview.status, 'ready');
    assert.equal(second.entity.currentVersion, first.entity.currentVersion);
    assert.equal(cloneCalls, 1); assert.equal(demoCalls, 2);
    assert.equal((await readFile(join(temp, 'sample.mp3'))).equals(audio), true);
    assert.equal(JSON.stringify(second).includes(key), false);
    const local = await fetch(base + second.preset.preview.url, { headers: { Range: 'bytes=0-2' } });
    assert.equal(local.status, 206); assert.equal(await local.text(), 'ID3');
    const record = await (await fetch(`${base}/api/voice/doubao/clones/${entity.id}?projectId=${project.id}`)).json();
    assert.equal(record.registration.status, 'ready');
  } finally { await new Promise(resolve => server.close(resolve)); studio.close(); await rm(temp, { recursive: true, force: true }); }
});

test('豆包分块合成保留原文和原生音频，复刻/系统音色正确选择resource', async () => {
  for (const resourceId of ['seed-icl-2.0', 'seed-tts-2.0', 'seed-tts-1.0']) {
    const result = await requestDoubaoTts({ ...input, resourceId, fetchImpl: async (url, options) => {
      assert.equal(url, 'https://openspeech.bytedance.com/api/v3/tts/unidirectional');
      assert.equal(options.headers['X-Api-Key'], key);
      assert.equal(options.headers['X-Api-Resource-Id'], resourceId);
      assert.match(options.headers['X-Api-Request-Id'], /^[a-f0-9-]{36}$/);
      assert.deepEqual(JSON.parse(options.body), { req_params: { text: input.text, speaker: input.voiceId, ...(resourceId === 'seed-icl-2.0' ? { model: 'seed-tts-2.0-standard' } : {}), audio_params: { format: 'mp3', sample_rate: 24000 } } });
      return ttsResponse();
    } });
    assert.deepEqual(result.audio, audio);
    assert.equal(result.contentType, 'audio/mpeg');
  }
  for (const response of [stream(lines({ code: 0, data: audio.toString('base64') })), stream(lines({ code: 0, data: 'bad!' }, { code: 20000000 })), stream(lines({ code: 123, message: key })), new Response(key, { status: 401 }), new Response(key)]) {
    await assert.rejects(requestDoubaoTts({ ...input, fetchImpl: async () => response }), error => !error.message.includes(key));
  }
  await assert.rejects(requestDoubaoTts({ ...input, fetchImpl: async () => { throw new Error(key); } }), error => error.code === 'DOUBAO_UNREACHABLE' && !error.message.includes(key));
  for (const overrides of [{ voiceId: '../escape' }, { resourceId: 'bad' }, { format: 'bad' }, { text: '' }, { apiKey: '' }]) await assert.rejects(requestDoubaoTts({ ...input, ...overrides, fetchImpl: async () => { assert.fail('invalid input sent'); } }));
});

test('豆包试听按音色类型转换方括号情绪，并在不支持时拒绝发送', async () => {
  const text = '[生气]这里写台词';
  const requests = [];
  const fetchImpl = async (_url, options) => {
    requests.push(JSON.parse(options.body).req_params);
    return ttsResponse();
  };
  for (const resourceId of ['seed-icl-2.0', 'seed-tts-2.0']) {
    await requestDoubaoTts({ ...input, text, resourceId, interpretEmotionTag: true, fetchImpl });
  }
  assert.equal(requests[0].text, '<cot text=生气>这里写台词</cot>');
  assert.equal(requests[0].model, 'seed-tts-2.0-expressive');
  assert.deepEqual(JSON.parse(requests[0].additions), { use_tag_parser: true });
  assert.equal(requests[1].text, '这里写台词');
  assert.equal(requests[1].model, undefined);
  assert.deepEqual(JSON.parse(requests[1].additions), { context_texts: ['用生气的语气说。'] });

  await requestDoubaoTts({ ...input, text, fetchImpl });
  await requestDoubaoTts({ ...input, interpretEmotionTag: true, fetchImpl });
  assert.equal(requests[2].text, text);
  assert.equal(requests[3].text, input.text);
  for (const request of requests.slice(2)) {
    assert.equal(request.model, 'seed-tts-2.0-standard');
    assert.equal(request.additions, undefined);
  }

  await assert.rejects(requestDoubaoTts({ ...input, text, resourceId: 'seed-tts-1.0', interpretEmotionTag: true, fetchImpl }));
  await assert.rejects(requestDoubaoTts({ ...input, text: '[生气]  ', interpretEmotionTag: true, fetchImpl }));
  assert.equal(requests.length, 4);
});

test('注册使用custom_speaker_id协议，音频上限与官方命名冲突在发送前拒绝', async () => {
  const body = { ...input, audio, format: 'mp3', demoText: VOICE_PREVIEW_TEXT };
  const result = await requestDoubaoClone({ ...body, fetchImpl: async (url, options) => {
    assert.equal(url, 'https://openspeech.bytedance.com/api/v3/tts/voice_clone');
    assert.equal(options.headers['X-Api-Key'], key);
    assert.deepEqual(JSON.parse(options.body), { speaker_id: 'custom_speaker_id', custom_speaker_id: input.voiceId, audio: { data: audio.toString('base64'), format: 'mp3' }, language: 0, extra_params: { demo_text: VOICE_PREVIEW_TEXT, enable_audio_denoise: false } });
    return cloneResponse(input.voiceId);
  } });
  assert.equal(result.providerStatus, 2);
  const found = await requestDoubaoVoice({ ...input, fetchImpl: async (url, options) => {
    assert.equal(url, 'https://openspeech.bytedance.com/api/v3/tts/get_voice');
    assert.deepEqual(JSON.parse(options.body), { speaker_id: 'custom_speaker_id', custom_speaker_id: input.voiceId });
    return Response.json({ status: 0 });
  } });
  assert.equal(found.providerStatus, 0);
  assert.equal((await requestDoubaoVoice({ ...input, fetchImpl: async () => Response.json({ code: 45001107 }, { status: 400 }) })).providerStatus, 0);
  await assert.rejects(requestDoubaoVoice({ ...input, fetchImpl: async () => Response.json({ code: 45000030, message: `requested resource not granted ${key}` }, { status: 403 }) }), error => /未获得.*授权/.test(error.message) && !error.message.includes(key));
  for (const voiceId of ['S_official_voice', 'zh_female_voice', 'studio_voice_streaming', 'studio_voice_', '../escape']) await assert.rejects(requestDoubaoClone({ ...body, voiceId, fetchImpl: async () => { assert.fail('invalid ID sent'); } }));
  await assert.rejects(requestDoubaoClone({ ...body, audio: Buffer.alloc(DOUBAO_CLONE_MAX_BYTES + 1), fetchImpl: async () => { assert.fail('oversize sent'); } }), /10 MB/);
  await assert.rejects(requestDoubaoClone({ ...body, fetchImpl: async () => cloneResponse('studio_other_voice') }), /身份或状态/);
});

test('注册并发去重，重启/超时/损坏记录不重提，密钥只加密保存', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'studio-doubao-ledger-'));
  try {
    let calls = 0, finish;
    const gate = new Promise(resolve => { finish = resolve; });
    const options = { dataDir: temp, env: {}, cryptImpl: (value, decrypt) => decrypt ? Buffer.from(value, 'base64').toString() : Buffer.from(value).toString('base64'), fetchImpl: async url => { if (url.endsWith('/get_voice')) return Response.json({ status: 0 }); calls++; return gate; } };
    const service = createDoubaoAudioService(options);
    service.save({ apiKey: key });
    assert.equal(service.publicState().configured, true);
    assert.equal(JSON.stringify(service.publicState()).includes(key), false);
    assert.equal((await readFile(join(temp, 'settings', 'doubao.dpapi'), 'utf8')).includes(key), false);
    const body = { voiceId: input.voiceId, audio, format: 'mp3', demoText: VOICE_PREVIEW_TEXT, source: { projectId: 'project_test', entityId: 'character_test' } };
    const first = service.clone(body), second = service.clone(body);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    const restarted = createDoubaoAudioService(options);
    assert.equal((await restarted.clone(body)).status, 'submission_unknown');
    assert.equal(calls, 1);
    finish(cloneResponse(input.voiceId));
    assert.equal((await first).status, 'ready');
    assert.equal((await second).status, 'ready');
    await service.clone(body); assert.equal(calls, 1);
    assert.throws(() => service.clone({ ...body, audio: Buffer.from('different') }), /不能覆盖/);
    const recordFile = join(temp, 'voice-clones', 'doubao', `${input.voiceId}.json`);
    assert.equal((await readFile(recordFile, 'utf8')).includes(key), false);
    await writeFile(recordFile, 'broken');
    assert.equal((await service.clone(body)).status, 'submission_unknown');
    const timed = createDoubaoAudioService({ dataDir: temp, env: { DOUBAO_API_KEY: key }, fetchImpl: async url => { if (url.endsWith('/get_voice')) return Response.json({ status: 0 }); calls++; throw new Error(key); } });
    const timeoutBody = { ...body, voiceId: 'studio_timeout_voice' };
    assert.equal((await timed.clone(timeoutBody)).status, 'submission_unknown');
    await timed.clone(timeoutBody); assert.equal(calls, 2);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('豆包预设对旧Fish客户端隔离，样音保留resource，拒绝跨供应商情绪', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'studio-doubao-library-')), requests = [];
  try {
    const fish = createFishAudioService({ dataDir: temp, env: {} }), minimax = createMiniMaxAudioService({ dataDir: temp, env: {} });
    const doubao = createDoubaoAudioService({ dataDir: temp, env: { DOUBAO_API_KEY: key }, fetchImpl: async (url, options) => { requests.push(options); return ttsResponse(); } });
    const service = createVoiceService({ fish, minimax, doubao, dataDir: temp, previewOptions: { validateMediaImpl: validate } });
    const preset = { id: 'voice_doubao_test', name: '系统音色', provider: 'doubao', voiceId: 'zh_female_test_bigtts', resourceId: 'seed-tts-2.0' };
    const legacy = { id: 'voice_doubao_guangxiyuanzhou', name: '广西男口音', provider: 'doubao', voiceId: 'zh_male_guangxiyuanzhou_moon_bigtts', resourceId: 'seed-tts-1.0' };
    assert.equal((await service.createPreset(preset)).preset.preview.status, 'ready');
    assert.equal(requests[0].headers['X-Api-Resource-Id'], preset.resourceId);
    assert.equal(JSON.parse(requests[0].body).req_params.text, VOICE_PREVIEW_TEXT);
    const added = await service.createPreset(legacy);
    assert.equal(added.preset.preview.status, 'ready');
    assert.equal(added.preset.preview.model, legacy.resourceId);
    assert.equal(requests[1].headers['X-Api-Resource-Id'], legacy.resourceId);
    assert.equal(JSON.parse(requests[1].body).req_params.speaker, legacy.voiceId);
    service.saveFishSettings({ voicePresets: [] });
    assert.deepEqual(fish.publicState().voicePresets, [preset, legacy].map(item => ({ ...item, note: '' })));
    await assert.rejects(service.synthesize({ text: '台词', voicePresetId: preset.id, emotion: 'calm' }), /不能用于豆包/);
    await assert.rejects(service.synthesize({ text: '台词', voicePresetId: preset.id, resourceId: 'seed-icl-2.0' }), /不匹配/);
    assert.throws(() => service.save({ provider: 'toString', apiKey: key }), /未知/);
    assert.equal(requests.length, 2);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('查询未授权时不注册；修复授权后只提交一次，未知注册经查询恢复而不重提', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'studio-doubao-recovery-'));
  let allowed = false, cloneCalls = 0, ready = false;
  try {
    const service = createDoubaoAudioService({ dataDir: temp, env: { DOUBAO_API_KEY: key }, fetchImpl: async (url, options) => {
      if (url.endsWith('/get_voice')) return !allowed ? Response.json({ code: 45000030, message: 'requested resource not granted' }, { status: 403 }) : ready ? cloneResponse(input.voiceId) : Response.json({ code: 45001107 }, { status: 400 });
      cloneCalls++; ready = true; throw new Error('lost response');
    } });
    const body = { voiceId: input.voiceId, audio, format: 'mp3', demoText: VOICE_PREVIEW_TEXT };
    assert.equal((await service.clone(body)).submitted, false); assert.equal(cloneCalls, 0);
    allowed = true;
    assert.equal((await service.clone(body)).status, 'submission_unknown'); assert.equal(cloneCalls, 1);
    assert.equal((await service.refresh(input.voiceId)).status, 'ready');
    assert.equal((await service.clone(body)).status, 'ready'); assert.equal(cloneCalls, 1);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
