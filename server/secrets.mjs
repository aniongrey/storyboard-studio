import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const secretFile = () => process.env.STUDIO_SECRET_FILE || path.join(process.env.LOCALAPPDATA || process.cwd(), 'StoryboardStudio', 'runninghub.dpapi');
let cachedKeys;

function powershell(script, input) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    input, encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  }).trim();
}

export function getRunningHubKey() {
  return getRunningHubKeys().find(entry => entry.enabled)?.key || '';
}

export function getRunningHubKeys() {
  if (cachedKeys !== undefined) return structuredClone(cachedKeys);
  if (process.env.RUNNINGHUB_API_KEY) return [{ key: process.env.RUNNINGHUB_API_KEY, enabled: true }];
  if (!fs.existsSync(secretFile())) return [];
  try {
    const plain = powershell('$ErrorActionPreference="Stop"; $null=[Reflection.Assembly]::LoadWithPartialName("System.Security"); $bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd()); $plain=[Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))', fs.readFileSync(secretFile(), 'utf8'));
    cachedKeys = plain.startsWith('[') ? validateKeys(JSON.parse(plain)) : validateKeys([plain]);
    return structuredClone(cachedKeys);
  } catch {
    throw Object.assign(new Error('无法解密本机 RunningHub 配置，请在设置里重新保存密钥'), { status: 503 });
  }
}

export function saveRunningHubKey(key) {
  saveRunningHubKeys([key]);
  return { configured: true };
}

function validateKeys(keys) {
  if (!Array.isArray(keys)) throw Object.assign(new Error('API Key 格式无效'), { status: 400 });
  const entries = keys.map(entry => typeof entry === 'string' ? { key: entry, enabled: true } : entry);
  if (entries.some(entry => !entry || typeof entry.key !== 'string' || !/^[a-zA-Z0-9_-]{16,256}$/.test(entry.key.trim()) || (entry.enabled !== undefined && typeof entry.enabled !== 'boolean'))) throw Object.assign(new Error('API Key 格式无效'), { status: 400 });
  const unique = new Map();
  for (const entry of entries) if (!unique.has(entry.key.trim())) unique.set(entry.key.trim(), { key: entry.key.trim(), enabled: entry.enabled !== false });
  return [...unique.values()];
}

export function saveRunningHubKeys(keys) {
  keys = validateKeys(keys);
  const encrypted = powershell('$ErrorActionPreference="Stop"; $null=[Reflection.Assembly]::LoadWithPartialName("System.Security"); $bytes=[Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd()); $encrypted=[Security.Cryptography.ProtectedData]::Protect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($encrypted))', JSON.stringify(keys));
  const file = secretFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, encrypted, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  cachedKeys = keys;
  return { configured: keys.length > 0, keyCount: keys.length };
}
