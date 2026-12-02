import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { safeWithin, sniffMedia, validateMedia } from './media.mjs';

export const VOICE_PREVIEW_TEXT = '你好，欢迎来到分镜工作台。这是一段音色测试，请听听我的声音。';
export const VOICE_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const identityFor = preset => createHash('sha256').update(`${preset.provider}\0${preset.voiceId}${preset.provider === 'doubao' ? `\0${preset.resourceId || 'seed-icl-2.0'}` : ''}`).digest('hex');
const validText = value => typeof value === 'string' && value.trim() && value.length <= 10000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value);

export function createVoicePreviewService({ dataDir, getPreset, providerState, synthesize, validateMediaImpl = validateMedia }) {
  const root = resolve(dataDir, 'voice-previews');
  const active = new Map();
  const directory = preset => join(root, identityFor(preset));
  const recordFor = preset => {
    const file = join(directory(preset), 'preview.json');
    if (!existsSync(file)) {
      try {
        if (existsSync(directory(preset)) && readdirSync(directory(preset)).some(name => /^(attempt_|audio_)/.test(name))) return { status: 'submission_unknown', error: '发现既有样音记录或音频，当前索引缺失；请先核对已有结果。' };
      } catch { return { status: 'submission_unknown', error: '样音目录无法核对，请先检查已有结果。' }; }
      return { status: 'missing' };
    }
    let record;
    try { record = JSON.parse(readFileSync(file, 'utf8')); } catch { return { status: 'submission_unknown', error: '样音记录无法读取，请先核对已有结果。' }; }
    if (record.provider !== preset.provider || record.voiceId !== preset.voiceId) return { status: 'submission_unknown', error: '样音身份记录不一致，请先核对已有结果。' };
    if (record.status === 'generating' && !active.has(identityFor(preset))) return { ...record, status: 'submission_unknown', error: '上次样音请求中断，结果尚待核对；不会重复生成。' };
    if (record.status === 'ready' && (!/^audio_[a-f0-9-]+\.(mp3|wav)$/.test(record.audioFile || '') || !existsSync(join(directory(preset), record.audioFile)))) return { ...record, status: 'submission_unknown', error: '已登记的样音文件不可用，请先核对原结果。' };
    if (!['ready', 'generating', 'failed', 'submission_unknown'].includes(record.status)) return { status: 'submission_unknown', error: '样音状态无效，请先核对已有结果。' };
    return record;
  };
  const persist = (preset, record) => {
    const folder = directory(preset);
    mkdirSync(folder, { recursive: true });
    const payload = JSON.stringify(record, null, 2);
    for (const filename of [`attempt_${record.attemptId}.json`, 'preview.json']) {
      const file = join(folder, filename);
      const temp = `${file}.${randomUUID()}.tmp`;
      writeFileSync(temp, payload, { flag: 'wx', mode: 0o600 });
      renameSync(temp, file);
    }
  };
  const state = preset => {
    const record = recordFor(preset);
    return { status: record.status, ...(record.status === 'ready' ? { url: `/api/voice/presets/${encodeURIComponent(preset.id)}/preview?v=${record.sha256}` } : {}),
      ...(record.request ? { text: record.request.originalText, actualText: record.request.text, model: record.request.model, emotion: record.request.emotion || '' } : {}),
      ...(record.error ? { error: record.error } : {}), ...(record.code ? { code: record.code } : {}),
      ...(Number.isFinite(record.providerStatus) ? { providerStatus: record.providerStatus } : {}) };
  };
  const newRecord = (preset, request, source) => ({ schemaVersion: 1, provider: preset.provider, voiceId: preset.voiceId,
    attemptId: randomUUID(), status: 'generating', source, createdAt: new Date().toISOString(), request });
  const storeAudio = async (preset, record, audio, expectedMp3 = false) => {
    if (!Buffer.isBuffer(audio) || audio.length < 32 || audio.length > VOICE_PREVIEW_MAX_BYTES) throw fail('样音文件为空、无效或超过 10 MB。');
    const type = sniffMedia(audio);
    if (type.kind !== 'audio' || !['.mp3', '.wav'].includes(type.extension) || expectedMp3 && type.extension !== '.mp3') throw fail('样音只支持原生 MP3 或 WAV 音频。');
    const audioFile = `audio_${record.attemptId}${type.extension}`;
    const file = join(directory(preset), audioFile);
    await fs.writeFile(`${file}.part`, audio, { flag: 'wx', mode: 0o600 });
    const metadata = await validateMediaImpl(`${file}.part`, 'audio');
    if (metadata.kind !== 'audio' || metadata.mime !== type.mime) throw fail('样音媒体校验结果不一致。');
    await fs.rename(`${file}.part`, file);
    const ready = { ...record, status: 'ready', completedAt: new Date().toISOString(), audioFile, mime: type.mime,
      size: audio.length, sha256: createHash('sha256').update(audio).digest('hex'), duration: metadata.duration, sampleRate: metadata.sampleRate, channels: metadata.channels };
    persist(preset, ready);
  };
  const generate = id => {
    const preset = getPreset(id);
    const identity = identityFor(preset);
    if (active.has(identity)) return active.get(identity);
    if (recordFor(preset).status !== 'missing') return Promise.resolve();
    const resourceId = preset.provider === 'doubao' ? preset.resourceId || 'seed-icl-2.0' : undefined;
    const model = resourceId?.startsWith('seed-tts-') ? resourceId : providerState(preset.provider).model;
    const request = { provider: preset.provider, voicePresetId: preset.id, voicePresetName: preset.name, voiceId: preset.voiceId, model,
      originalText: VOICE_PREVIEW_TEXT, text: preset.provider === 'fish' ? `[calm and even] ${VOICE_PREVIEW_TEXT}` : VOICE_PREVIEW_TEXT,
      ...(preset.provider === 'minimax' ? { emotion: 'calm' } : {}), ...(resourceId ? { resourceId } : {}), format: 'mp3' };
    const record = newRecord(preset, request, 'generated');
    persist(preset, record);
    const task = (async () => {
      let received = false;
      try {
        const result = await synthesize({ provider: request.provider, voiceId: request.voiceId, text: request.text, emotion: request.emotion, format: request.format, ...(request.resourceId ? { resourceId: request.resourceId } : {}) });
        received = true;
        await storeAudio(preset, record, result.audio, true);
      } catch (error) {
        const code = typeof error.code === 'string' && /^(FISH|MINIMAX|DOUBAO)_[A-Z_]+$/.test(error.code) ? error.code : undefined;
        const providerStatus = Number.isFinite(error.providerStatus) ? error.providerStatus : undefined;
        const uncertain = !received && (!code && !(error.status >= 400 && error.status < 500) || /TIMEOUT|UNREACHABLE|INVALID_AUDIO/.test(code || '') || providerStatus === 1001 || providerStatus === 504);
        persist(preset, { ...record, status: uncertain ? 'submission_unknown' : 'failed', completedAt: new Date().toISOString(),
          error: received ? '语音已返回，但本机媒体校验或保存未完成；不会重复生成。' : uncertain ? '样音请求结果尚待核对；不会重复生成。' : '样音生成失败，请检查供应商配置、音色或额度；不会自动重试。',
          ...(code ? { code } : {}), ...(providerStatus !== undefined ? { providerStatus } : {}) });
      }
    })().finally(() => active.delete(identity));
    active.set(identity, task);
    return task;
  };
  const importAudio = (id, body = {}) => {
    const preset = getPreset(id);
    const identity = identityFor(preset);
    if (active.has(identity)) throw fail('该音色样音正在处理中，请先等待当前结果。', 409);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['audioBase64', 'text', 'actualText', 'model', 'emotion'].includes(key))) throw fail('请仅提供音频内容及样音文字、模型、情绪信息。');
    const { audioBase64, text, actualText = text, model = 'unknown', emotion = '' } = body;
    if (typeof audioBase64 !== 'string' || !audioBase64 || audioBase64.length > Math.ceil(VOICE_PREVIEW_MAX_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(audioBase64)) throw fail('样音内容无效或超过 10 MB。');
    if (!validText(text) || !validText(actualText) || typeof model !== 'string' || !model.trim() || model.length > 160 || /[\u0000-\u001f]/.test(model) || typeof emotion !== 'string' || emotion.length > 80 || /[\u0000-\u001f]/.test(emotion)) throw fail('请提供有效的样音文字、实际发送文本、模型及情绪信息。');
    const audio = Buffer.from(audioBase64, 'base64');
    if (audio.toString('base64') !== audioBase64) throw fail('样音编码无效。');
    const type = sniffMedia(audio);
    if (type.kind !== 'audio' || !['.mp3', '.wav'].includes(type.extension)) throw fail('样音只支持 MP3 或 WAV。');
    if (recordFor(preset).status === 'ready') return Promise.resolve();
    const record = newRecord(preset, { provider: preset.provider, voicePresetId: preset.id, voicePresetName: preset.name, voiceId: preset.voiceId, model, originalText: text, text: actualText, emotion, format: type.extension.slice(1) }, 'imported');
    persist(preset, record);
    const task = storeAudio(preset, record, audio).catch(() => {
      persist(preset, { ...record, status: 'failed', error: '导入样音未通过本机媒体校验或保存失败，请检查音频文件。', completedAt: new Date().toISOString() });
    }).finally(() => active.delete(identity));
    active.set(identity, task);
    return task;
  };
  const fileFor = async id => {
    const preset = getPreset(id);
    const record = recordFor(preset);
    if (record.status !== 'ready') throw fail('该音色尚无可播放的本地样音。', 404);
    return { file: await safeWithin(root, join(identityFor(preset), record.audioFile)), mime: record.mime, etag: record.sha256 };
  };
  return { state, generate, importAudio, fileFor };
}
