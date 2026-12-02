import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { saveRunningHubKey, getRunningHubKey, saveRunningHubKeys, getRunningHubKeys } from '../server/secrets.mjs';

test('Windows DPAPI roundtrip persists encrypted credentials and rejects invalid input', { skip: process.platform !== 'win32' }, async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'studio-key-'));
  const previous = process.env.STUDIO_SECRET_FILE;
  process.env.STUDIO_SECRET_FILE = path.join(temp, 'test.dpapi');
  const sample = 'test-only-credential-0123456789';
  try {
    assert.throws(() => saveRunningHubKey('bad'), /格式无效/);
    // A blocked leftover at the old fixed path must not prevent saving.
    await mkdir(`${process.env.STUDIO_SECRET_FILE}.tmp`);
    assert.deepEqual(saveRunningHubKey(sample), { configured: true });
    assert.equal(getRunningHubKey(), sample);
    const saved = await readFile(process.env.STUDIO_SECRET_FILE, 'utf8');
    assert.ok(saved.length > sample.length);
    assert.ok(!saved.includes(sample));
    assert.deepEqual(saveRunningHubKey(sample), { configured: true });
    const beforeFailure = await readFile(process.env.STUDIO_SECRET_FILE, 'utf8');
    const rename = mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('test rename blocked'), { code: 'EPERM' }); });
    try {
      assert.throws(() => saveRunningHubKey('test-only-replacement-0123456789'), /test rename blocked/);
    } finally {
      rename.mock.restore();
    }
    assert.equal(await readFile(process.env.STUDIO_SECRET_FILE, 'utf8'), beforeFailure);
    assert.equal(getRunningHubKey(), sample);
    assert.deepEqual((await readdir(temp)).sort(), ['test.dpapi', 'test.dpapi.tmp']);
    const moduleUrl = pathToFileURL(path.resolve('server/secrets.mjs')).href;
    execFileSync(process.execPath, ['--input-type=module', '-e', `import assert from 'node:assert/strict'; import {getRunningHubKey} from ${JSON.stringify(moduleUrl)}; assert.equal(getRunningHubKey(),process.env.STUDIO_TEST_KEY);`], {
      env: { ...process.env, RUNNINGHUB_API_KEY: '', STUDIO_TEST_KEY: sample }, windowsHide: true, stdio: 'pipe'
    });
    const legacy = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$ErrorActionPreference="Stop"; Add-Type -AssemblyName System.Security; $bytes=[Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd()); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))'], { input: sample, encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
    fs.writeFileSync(process.env.STUDIO_SECRET_FILE, legacy.trim());
    execFileSync(process.execPath, ['--input-type=module', '-e', `import assert from 'node:assert/strict'; import {getRunningHubKeys} from ${JSON.stringify(moduleUrl)}; assert.deepEqual(getRunningHubKeys(),[{key:process.env.STUDIO_TEST_KEY,enabled:true}]);`], {
      env: { ...process.env, RUNNINGHUB_API_KEY: '', STUDIO_TEST_KEY: sample }, windowsHide: true, stdio: 'pipe'
    });
    const second = 'test-only-second-credential-0123456789';
    assert.deepEqual(saveRunningHubKeys([sample, ` ${second} `, sample]), { configured: true, keyCount: 2 });
    assert.deepEqual(getRunningHubKeys(), [{ key: sample, enabled: true }, { key: second, enabled: true }]);
    const multiSaved = await readFile(process.env.STUDIO_SECRET_FILE, 'utf8');
    assert.ok(!multiSaved.includes(sample) && !multiSaved.includes(second));
    assert.throws(() => saveRunningHubKeys([sample, 'bad']), /格式无效/);
    assert.equal(await readFile(process.env.STUDIO_SECRET_FILE, 'utf8'), multiSaved);
    const disabled = [{ key: sample, enabled: false }, { key: second, enabled: true }];
    saveRunningHubKeys(disabled);
    assert.equal(getRunningHubKey(), second);
    assert.deepEqual(getRunningHubKeys(), disabled);
    assert.throws(() => saveRunningHubKeys([{ key: second, enabled: 'false' }]), /格式无效/);
    execFileSync(process.execPath, ['--input-type=module', '-e', `import assert from 'node:assert/strict'; import {getRunningHubKeys} from ${JSON.stringify(moduleUrl)}; assert.deepEqual(getRunningHubKeys(),JSON.parse(process.env.STUDIO_TEST_KEYS));`], {
      env: { ...process.env, RUNNINGHUB_API_KEY: '', STUDIO_TEST_KEYS: JSON.stringify(disabled) }, windowsHide: true, stdio: 'pipe'
    });
    assert.deepEqual(saveRunningHubKeys([]), { configured: false, keyCount: 0 });
    assert.deepEqual(getRunningHubKeys(), []);
  } finally {
    if (previous === undefined) delete process.env.STUDIO_SECRET_FILE;
    else process.env.STUDIO_SECRET_FILE = previous;
    await rm(temp, { recursive: true, force: true });
  }
});
