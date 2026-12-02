import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { childEnvironment } from './codex.mjs';

export const DOUBAO_AUDIO_BASE = 'https://openspeech.bytedance.com';
export const DOUBAO_AUDIO_MODEL = 'seed-tts-2.0-standard';
export const DOUBAO_RESOURCES = ['seed-icl-2.0', 'seed-tts-2.0', 'seed-tts-1.0'];
export const DOUBAO_CLONE_MAX_BYTES = 10 * 1024 * 1024;
const fail = (message, status = 400, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const validVoice = id => typeof id === 'string' && /^[A-Za-z][A-Za-z0-9_-]{7,255}$/.test(id);
const safeCode = value => Number.isInteger(value) ? value : undefined;
const atomicJson = (file, value) => {
  mkdirSync(resolve(file, '..'), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 }); renameSync(temp, file); }
  finally { rmSync(temp, { force: true }); }
};
const crypt = (input, decrypt = false) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
  '$ErrorActionPreference="Stop"; $null=[Reflection.Assembly]::LoadWithPartialName("System.Security"); ' + (decrypt
    ? '$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd()); $plain=[Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))'
    : '$bytes=[Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd()); $encrypted=[Security.Cryptography.ProtectedData]::Protect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($encrypted))')],
  { input, encoding: 'utf8', timeout: 12000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: childEnvironment() }).trim();

async function providerRequest(endpoint, body, { apiKey, fetchImpl, timeoutMs, requestId = randomUUID(), resourceId }) {
  if (!apiKey) throw fail('未配置豆包语音 API Key。', 409, { code: 'DOUBAO_KEY_MISSING' });
  let response;
  try {
    response = await fetchImpl(`${DOUBAO_AUDIO_BASE}/api/v3/tts/${endpoint}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': apiKey, 'X-Api-Request-Id': requestId, ...(resourceId ? { 'X-Api-Resource-Id': resourceId } : {}) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  } catch { throw fail('豆包语音连接失败或请求超时；请先核对已有结果。', 502, { code: 'DOUBAO_UNREACHABLE' }); }
  if (!response.ok) {
    let providerStatus, hint = '';
    try {
      const data = await response.json(); providerStatus = safeCode(data.code);
      const message = typeof data.message === 'string' ? data.message : '';
      if (/resource.*not.*grant|permission.*denied/i.test(message)) hint = '当前 API Key 未获得所请求服务的授权';
      else if (/invalid.*(?:api.?key|token)|(?:api.?key|token).*invalid/i.test(message)) hint = 'API Key 无效或已过期';
      else if (/quota|balance|credit|payment/i.test(message)) hint = '服务额度、余额或付费状态不满足要求';
    } catch {}
    throw fail(`豆包语音 HTTP ${response.status}${providerStatus !== undefined ? `（错误码 ${providerStatus}）` : ''}，${hint || '请检查服务权限、音色和额度'}。`, [401, 403].includes(response.status) ? 409 : 502,
      { code: 'DOUBAO_PROVIDER_ERROR', providerStatus, httpStatus: response.status });
  }
  return response;
}

export async function requestDoubaoTts({ text, voiceId, resourceId = 'seed-icl-2.0', interpretEmotionTag = false, format = 'mp3', apiKey, fetchImpl = globalThis.fetch, timeoutMs = 120000 }) {
  if (typeof text !== 'string' || !text.trim() || text.length > 10000) throw fail('豆包语音台词为空或超过 10,000 字符。');
  if (!validVoice(voiceId)) throw fail('豆包音色 ID 需 8–256 位字母、数字、下划线或连字符，并以字母开头。');
  if (!DOUBAO_RESOURCES.includes(resourceId)) throw fail('未知的豆包音色类型。');
  if (!['mp3', 'wav', 'pcm'].includes(format)) throw fail('音频格式必须是 mp3 / wav / pcm。');
  const params = { text, speaker: voiceId, audio_params: { format, sample_rate: 24000 } };
  if (resourceId === 'seed-icl-2.0') params.model = DOUBAO_AUDIO_MODEL;
  const tag = interpretEmotionTag === true ? text.match(/^\s*\[([\p{Script=Han}]+)\]/u) : null;
  if (tag) {
    const dialogue = text.slice(tag[0].length);
    if (!dialogue.trim()) throw fail('请在豆包试听情绪标签后填写台词。');
    if (resourceId === 'seed-tts-1.0') throw fail('方括号情绪试听需要豆包系统音色 2.0 或声音复刻 2.0。');
    if (resourceId === 'seed-icl-2.0') {
      params.model = 'seed-tts-2.0-expressive';
      params.text = `<cot text=${tag[1]}>${dialogue}</cot>`;
      params.additions = JSON.stringify({ use_tag_parser: true });
    } else {
      params.text = dialogue;
      params.additions = JSON.stringify({ context_texts: [`用${tag[1]}的语气说。`] });
    }
  }
  const response = await providerRequest('unidirectional', { req_params: params }, { apiKey, fetchImpl, timeoutMs, resourceId });
  const chunks = []; let size = 0, pending = '', complete = false;
  const parse = line => {
    if (!line.trim()) return;
    const data = JSON.parse(line);
    if (data.code === 20000000) { complete = true; return; }
    if (data.code !== 0) throw fail(`豆包语音合成失败（错误码 ${safeCode(data.code) ?? '未知'}）。`, 502, { code: 'DOUBAO_PROVIDER_ERROR', providerStatus: safeCode(data.code) });
    if (data.data) {
      if (typeof data.data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(data.data)) throw new Error('invalid base64');
      const audio = Buffer.from(data.data, 'base64');
      if (audio.toString('base64') !== data.data) throw new Error('invalid base64');
      size += audio.length;
      if (size > 100 * 1024 * 1024) throw new Error('audio too large');
      chunks.push(audio);
    }
  };
  try {
    const decoder = new TextDecoder();
    for await (const chunk of response.body) {
      pending += decoder.decode(chunk, { stream: true });
      if (pending.length > 140 * 1024 * 1024) throw new Error('stream too large');
      let end;
      while ((end = pending.indexOf('\n')) >= 0) { parse(pending.slice(0, end)); pending = pending.slice(end + 1); if (complete) break; }
      if (complete) break;
    }
    if (!complete) parse(pending + decoder.decode());
    if (!complete || !size) throw new Error('incomplete stream');
  } catch (error) {
    if (error.code === 'DOUBAO_PROVIDER_ERROR') throw error;
    throw fail('豆包语音未返回完整有效的音频；不会自动重试。', 502, { code: 'DOUBAO_INVALID_AUDIO' });
  }
  return { ok: true, audio: Buffer.concat(chunks), size, contentType: { mp3: 'audio/mpeg', wav: 'audio/wav', pcm: 'audio/pcm' }[format] };
}

async function voiceResult(response, voiceId) {
  let data;
  try { data = await response.json(); } catch { throw fail('豆包音色响应不完整；请先核对远端状态。', 502, { code: 'DOUBAO_INVALID_AUDIO' }); }
  if (data.code !== undefined && data.code !== 0) throw fail(`豆包音色请求失败（错误码 ${safeCode(data.code) ?? '未知'}）。`, 502, { code: 'DOUBAO_PROVIDER_ERROR', providerStatus: safeCode(data.code) });
  if (![0, 1, 2, 3, 4].includes(data.status) || data.status !== 0 && (data.custom_speaker_id || data.speaker_id) !== voiceId) throw fail('豆包音色注册身份或状态无法确认；请核对远端结果。', 502, { code: 'DOUBAO_INVALID_AUDIO' });
  return { speakerId: voiceId, providerStatus: data.status, demoUrl: Array.isArray(data.speaker_status) ? data.speaker_status.find(item => item.model_type === 5)?.demo_audio || '' : '',
    availableTrainingTimes: safeCode(data.available_training_times), logId: /^[A-Za-z0-9_-]{1,200}$/.test(response.headers.get('X-Tt-Logid') || '') ? response.headers.get('X-Tt-Logid') : '' };
}

export async function requestDoubaoVoice({ voiceId, apiKey, fetchImpl = globalThis.fetch, timeoutMs = 30000 }) {
  if (!validVoice(voiceId)) throw fail('豆包音色 ID 无效。');
  try { return await voiceResult(await providerRequest('get_voice', { speaker_id: 'custom_speaker_id', custom_speaker_id: voiceId }, { apiKey, fetchImpl, timeoutMs }), voiceId); }
  catch (error) { if ([400, 404].includes(error.httpStatus) && error.providerStatus === 45001107) return { speakerId: voiceId, providerStatus: 0, demoUrl: '' }; throw error; }
}

export async function requestDoubaoClone({ voiceId, audio, format, demoText, apiKey, fetchImpl = globalThis.fetch, timeoutMs = 180000, requestId }) {
  if (!validVoice(voiceId) || /^(S_|ICL_|MIX_|DiT_|BV|[a-z]{2}_|(?:wvae|moon|mercury|venus|earth|mars|jupiter|saturn|uranus|neptune|pluto|umm)_)/i.test(voiceId) || /(?:[-_]|_(?:bigtts|bigtts_cc|tob|cs_tob|streaming))$/i.test(voiceId)) throw fail('自定义豆包音色代号格式无效或与官方命名冲突。');
  if (!Buffer.isBuffer(audio) || !audio.length || audio.length > DOUBAO_CLONE_MAX_BYTES) throw fail('复刻音频为空或超过 10 MB。');
  if (!['mp3', 'wav', 'ogg', 'm4a', 'aac', 'pcm'].includes(format)) throw fail('不支持的豆包复刻音频格式。');
  if (typeof demoText !== 'string' || demoText.length < 4 || demoText.length > 300) throw fail('复刻试听文本须为 4–300 字。');
  const response = await providerRequest('voice_clone', { speaker_id: 'custom_speaker_id', custom_speaker_id: voiceId,
    audio: { data: audio.toString('base64'), format }, language: 0, extra_params: { demo_text: demoText, enable_audio_denoise: false } }, { apiKey, fetchImpl, timeoutMs, requestId });
  return voiceResult(response, voiceId);
}

export function createDoubaoAudioService({ dataDir, env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 180000, cryptImpl = crypt } = {}) {
  const settingsDir = resolve(dataDir, 'settings');
  const keyFile = join(settingsDir, 'doubao.dpapi');
  const root = resolve(dataDir, 'voice-clones', 'doubao');
  const active = new Map(); let secretCache;
  const publicState = () => ({ configured: Boolean(String(env.DOUBAO_API_KEY || '').trim()) || existsSync(keyFile), model: DOUBAO_AUDIO_MODEL, resources: DOUBAO_RESOURCES });
  const authKey = () => {
    if (String(env.DOUBAO_API_KEY || '').trim()) return env.DOUBAO_API_KEY.trim();
    if (secretCache !== undefined) return secretCache;
    if (!existsSync(keyFile)) return '';
    try { return secretCache = cryptImpl(readFileSync(keyFile, 'utf8'), true); }
    catch { throw fail('无法解密本机豆包语音密钥，请重新保存 Key。', 503); }
  };
  const save = ({ apiKey, clearKey } = {}) => {
    if (apiKey !== undefined && (typeof apiKey !== 'string' || apiKey.trim().length < 8 || apiKey.length > 4000 || /[\u0000-\u001f\u007f]/.test(apiKey))) throw fail('API Key 长度或格式无效。');
    if (apiKey) {
      let encrypted;
      try { encrypted = cryptImpl(apiKey.trim()); } catch { throw fail('无法使用 Windows DPAPI 保存豆包语音密钥。', 503); }
      mkdirSync(settingsDir, { recursive: true });
      const temp = `${keyFile}.${randomUUID()}.tmp`;
      try { writeFileSync(temp, encrypted, { flag: 'wx', mode: 0o600 }); renameSync(temp, keyFile); }
      finally { rmSync(temp, { force: true }); }
    } else if (clearKey) rmSync(keyFile, { force: true });
    secretCache = undefined;
    return publicState();
  };
  const recordFile = voiceId => {
    if (!validVoice(voiceId)) throw fail('豆包音色 ID 无效。');
    return join(root, `${voiceId}.json`);
  };
  const state = voiceId => {
    const file = recordFile(voiceId);
    if (!existsSync(file)) return { voiceId, status: 'missing' };
    let record;
    try { record = JSON.parse(readFileSync(file, 'utf8')); } catch { return { voiceId, status: 'submission_unknown' }; }
    if (record.voiceId !== voiceId || !['ready', 'training', 'failed', 'submitting', 'submission_unknown'].includes(record.status)) return { voiceId, status: 'submission_unknown' };
    return record.status === 'submitting' && !active.has(voiceId) ? { ...record, status: 'submission_unknown' } : record;
  };
  const clone = input => {
    const { voiceId, audio, format, demoText, source } = input;
    if (active.has(voiceId)) return active.get(voiceId);
    const previous = state(voiceId);
    const sha256 = createHash('sha256').update(audio).digest('hex');
    if (previous.status !== 'missing') {
      if (previous.request?.sha256 && previous.request.sha256 !== sha256) throw fail('此音色已有其他样本的注册记录，请先核对，不能覆盖注册。', 409);
      if (previous.status !== 'failed' || previous.submitted !== false) return Promise.resolve(previous);
      atomicJson(join(root, 'attempts', `${voiceId}_${previous.requestId}.json`), previous);
    }
    const apiKey = authKey();
    if (!apiKey) throw fail('未配置豆包语音 API Key。', 409, { code: 'DOUBAO_KEY_MISSING' });
    const record = { voiceId, status: 'submitting', submitted: false, requestId: randomUUID(), createdAt: new Date().toISOString(),
      request: { provider: 'doubao', model: DOUBAO_AUDIO_MODEL, speaker_id: 'custom_speaker_id', custom_speaker_id: voiceId, format, sha256, size: audio.length, language: 0, demoText, enableAudioDenoise: false, source } };
    atomicJson(recordFile(voiceId), record);
    const task = (async () => {
      let next;
      try {
        const found = await requestDoubaoVoice({ voiceId, apiKey, fetchImpl });
        let result = found;
        if (found.providerStatus === 0) {
          record.submitted = true;
          atomicJson(recordFile(voiceId), record);
          result = await requestDoubaoClone({ voiceId, audio, format, demoText, apiKey, fetchImpl, timeoutMs, requestId: record.requestId });
        }
        next = { ...record, ...result, status: [2, 4].includes(result.providerStatus) ? 'ready' : result.providerStatus === 1 ? 'training' : 'failed' };
      } catch (error) {
        const uncertain = !error.code || /UNREACHABLE|INVALID_AUDIO/.test(error.code) || error.httpStatus >= 500;
        next = { ...record, status: uncertain ? 'submission_unknown' : 'failed', error: uncertain ? '注册结果尚待核对，不会重复提交。' : '注册失败，请核对豆包权限、音频及额度。',
          ...(error.code?.startsWith('DOUBAO_') ? { code: error.code } : {}), ...(safeCode(error.providerStatus) !== undefined ? { providerStatus: error.providerStatus } : {}), ...(error.httpStatus ? { httpStatus: error.httpStatus } : {}) };
      }
      next.completedAt = new Date().toISOString();
      atomicJson(recordFile(voiceId), next);
      return next;
    })().finally(() => active.delete(voiceId));
    active.set(voiceId, task);
    return task;
  };
  const refresh = async voiceId => {
    if (active.has(voiceId)) return active.get(voiceId);
    const record = state(voiceId);
    const result = await requestDoubaoVoice({ voiceId, apiKey: authKey(), fetchImpl });
    const { error, code, httpStatus, ...previous } = record;
    const next = { ...previous, ...result, status: [2, 4].includes(result.providerStatus) ? 'ready' : result.providerStatus === 1 ? 'training' : record.status === 'missing' ? 'missing' : 'failed', queriedAt: new Date().toISOString() };
    if (record.status !== 'missing') atomicJson(recordFile(voiceId), next);
    return next;
  };
  const downloadDemo = async voiceId => {
    const record = state(voiceId);
    const url = new URL(record.demoUrl);
    if (record.status !== 'ready' || url.protocol !== 'https:' || url.username || url.password || !/(^|\.)bytespeech\.com$/.test(url.hostname)) throw fail('豆包注册试听地址不可用，请核对原注册结果。', 409);
    let response;
    try { response = await fetchImpl(url.href, { signal: AbortSignal.timeout(30000), redirect: 'error' }); } catch { throw fail('注册已成功，但试听文件下载失败；可重新下载，无需重新注册。', 502); }
    if (!response.ok) throw fail('注册已成功，但试听链接不可下载；无需重新注册。', 502);
    const chunks = []; let size = 0;
    for await (const chunk of response.body) { size += chunk.length; if (size > DOUBAO_CLONE_MAX_BYTES) throw fail('豆包注册试听超过 10 MB。', 502); chunks.push(chunk); }
    return Buffer.concat(chunks);
  };
  return { publicState, save, state, clone, refresh, downloadDemo,
    synthesize: input => requestDoubaoTts({ ...input, apiKey: authKey(), fetchImpl, timeoutMs }) };
}
