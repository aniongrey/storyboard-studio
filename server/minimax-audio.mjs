import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const MINIMAX_AUDIO_BASE = 'https://api.minimax.cn';
export const MINIMAX_AUDIO_MODELS = ['speech-2.8-hd', 'speech-2.8-turbo', 'speech-2.6-hd', 'speech-2.6-turbo', 'speech-02-hd', 'speech-02-turbo'];
const COMMON_EMOTIONS = [
  { id: 'happy', label: '高兴' }, { id: 'sad', label: '悲伤' }, { id: 'angry', label: '愤怒' },
  { id: 'fearful', label: '害怕' }, { id: 'disgusted', label: '厌恶' }, { id: 'surprised', label: '惊讶' }, { id: 'calm', label: '中性' },
];
const emotionsFor = model => ['speech-2.6-hd', 'speech-2.6-turbo'].includes(model)
  ? [...COMMON_EMOTIONS, { id: 'fluent', label: '生动' }, { id: 'whisper', label: '低语' }] : COMMON_EMOTIONS;
const fail = (message, status = 400, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const protectScript = '$ErrorActionPreference="Stop"; $null=[Reflection.Assembly]::LoadWithPartialName("System.Security"); $bytes=[Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd()); $encrypted=[Security.Cryptography.ProtectedData]::Protect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($encrypted))';
const unprotectScript = '$ErrorActionPreference="Stop"; $null=[Reflection.Assembly]::LoadWithPartialName("System.Security"); $bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd()); $plain=[Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))';
const powershell = (script, input) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
  input, encoding: 'utf8', timeout: 12000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
}).trim();

export async function requestMiniMaxTts({ text, voiceId, emotion, format = 'mp3', model = MINIMAX_AUDIO_MODELS[0], apiKey, fetchImpl = globalThis.fetch, timeoutMs = 120000 }) {
  if (!apiKey) throw fail('未配置 MiniMax API Key。', 409, { code: 'MINIMAX_KEY_MISSING' });
  if (typeof text !== 'string' || !text.trim() || [...text].length > 10000) throw fail('MiniMax 台词文本为空或超过 10,000 字符。');
  if (typeof voiceId !== 'string' || !voiceId.trim() || voiceId.length > 256 || /[\u0000-\u001f\u007f]/.test(voiceId)) throw fail('MiniMax 音色 ID 无效。');
  if (!MINIMAX_AUDIO_MODELS.includes(model)) throw fail('不支持的 MiniMax 语音模型。');
  if (emotion !== undefined && emotion !== '' && !emotionsFor(model).some(item => item.id === emotion)) throw fail('当前 MiniMax 模型不支持所选情绪。');
  if (!['mp3', 'wav', 'pcm'].includes(format)) throw fail('音频格式必须是 mp3 / wav / pcm。');
  let response;
  try {
    response = await fetchImpl(`${MINIMAX_AUDIO_BASE}/v1/t2a_v2`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ model, text, stream: false, output_format: 'hex',
        voice_setting: { voice_id: voiceId.trim(), speed: 1, vol: 1, pitch: 0, ...(emotion ? { emotion } : {}) },
        audio_setting: { sample_rate: 32000, bitrate: 128000, format, channel: 1 }, language_boost: 'auto' }),
    });
  } catch {
    throw fail('连接 MiniMax 失败或请求超时，请稍后重试。', 502, { code: 'MINIMAX_UNREACHABLE' });
  }
  if (!response.ok) throw fail(`MiniMax HTTP ${response.status}，请检查密钥、额度和网络。`, [401, 403].includes(response.status) ? 409 : 502, { code: 'MINIMAX_PROVIDER_ERROR', providerStatus: response.status });
  let data;
  try { data = await response.json(); } catch { throw fail('MiniMax 返回的语音数据无效。', 502, { code: 'MINIMAX_INVALID_AUDIO' }); }
  const status = data?.base_resp?.status_code;
  if (status !== 0) throw fail(`MiniMax 语音合成失败（状态码 ${Number.isFinite(status) ? status : '未知'}），请检查密钥、音色和额度。`, status === 1004 ? 409 : 502, { code: 'MINIMAX_PROVIDER_ERROR', providerStatus: status });
  const hex = data?.data?.audio;
  if (typeof hex !== 'string' || !hex || hex.length % 2 || hex.length > 400 * 1024 * 1024 || !/^[a-f0-9]+$/i.test(hex)) throw fail('MiniMax 未返回有效的音频。', 502, { code: 'MINIMAX_INVALID_AUDIO' });
  const audio = Buffer.from(hex, 'hex');
  return { ok: true, audio, size: audio.length, contentType: { mp3: 'audio/mpeg', wav: 'audio/wav', pcm: 'audio/pcm' }[format] };
}

export function createMiniMaxAudioService({ dataDir, env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 120000 } = {}) {
  const settingsDir = resolve(dataDir, 'settings');
  const settingsFile = join(settingsDir, 'minimax.json');
  const keyFile = join(settingsDir, 'minimax.dpapi');
  let secretCache;
  const settings = () => {
    let saved = {};
    try { saved = JSON.parse(readFileSync(settingsFile, 'utf8')); } catch {}
    return { model: MINIMAX_AUDIO_MODELS.includes(saved?.model) ? saved.model : MINIMAX_AUDIO_MODELS[0], updatedAt: typeof saved?.updatedAt === 'string' ? saved.updatedAt : '' };
  };
  const hasKey = () => Boolean(String(env.MINIMAX_API_KEY || '').trim()) || existsSync(keyFile);
  const publicState = () => {
    const current = settings();
    return { ...current, configured: hasKey(), models: MINIMAX_AUDIO_MODELS, emotions: emotionsFor(current.model) };
  };
  const authKey = () => {
    if (String(env.MINIMAX_API_KEY || '').trim()) return env.MINIMAX_API_KEY.trim();
    if (secretCache !== undefined) return secretCache;
    if (!existsSync(keyFile)) return '';
    try { secretCache = powershell(unprotectScript, readFileSync(keyFile, 'utf8')); }
    catch { throw fail('无法解密本机 MiniMax 密钥，请重新保存 Key。', 503); }
    return secretCache;
  };
  const save = ({ model, apiKey, clearKey } = {}) => {
    const nextModel = model ?? settings().model;
    if (!MINIMAX_AUDIO_MODELS.includes(nextModel)) throw fail('不支持的 MiniMax 语音模型。');
    if (apiKey !== undefined && typeof apiKey !== 'string') throw fail('API Key 格式无效。');
    const key = apiKey?.trim();
    if (key && (key.length < 8 || key.length > 4000 || /[\r\n]/.test(key))) throw fail('API Key 长度或格式异常。');
    mkdirSync(settingsDir, { recursive: true });
    if (key) {
      let encrypted;
      try { encrypted = powershell(protectScript, key); }
      catch { throw fail('无法使用 Windows DPAPI 保存密钥。可以改用环境变量 MINIMAX_API_KEY。', 503); }
      const temp = `${keyFile}.${randomUUID()}.tmp`;
      try { writeFileSync(temp, encrypted, { mode: 0o600, flag: 'wx' }); renameSync(temp, keyFile); }
      finally { rmSync(temp, { force: true }); }
      secretCache = undefined;
    } else if (clearKey) { rmSync(keyFile, { force: true }); secretCache = undefined; }
    const temp = `${settingsFile}.${randomUUID()}.tmp`;
    try { writeFileSync(temp, JSON.stringify({ model: nextModel, updatedAt: new Date().toISOString() }, null, 2), { flag: 'wx', mode: 0o600 }); renameSync(temp, settingsFile); }
    finally { rmSync(temp, { force: true }); }
    return publicState();
  };
  const synthesize = ({ text, voiceId, emotion, format }) => requestMiniMaxTts({ text, voiceId, emotion, format, model: settings().model, apiKey: authKey(), fetchImpl, timeoutMs });
  return { publicState, save, synthesize, hasKey, paths: { settingsFile, keyFile } };
}
