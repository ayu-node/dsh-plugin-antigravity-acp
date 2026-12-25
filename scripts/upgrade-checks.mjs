import assert from 'node:assert/strict';
import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { verifyTree } from './release-policy.mjs';

// 0.7.0 has no local tag: this is a pinned historical source tree, not a registry archive.
export const baselineVersions = Object.freeze({
  '0.7.0': '6e5aa2ec29e383c8de9060b39924316402fd2fb3',
  '0.7.2': 'd13832da1bb8fc8ca7f6db6437b1b22abebc1f85',
  '0.8.0': '7df1a74ee39df3f923feca594306681b55d81019',
  '0.8.1': 'dd2bb4b89f7c718efe24c4bc7a0cc3c55d18ac8b',
  '0.9.3': 'bcb1336296fad7bdef9ebf5c6671abfc47878ab0',
  '0.8.2': 'cfc90e7889974442948263fb44f650092255712e',
});

export function closeStore(store, version) {
  if (lacksFailover(version)) return; // synchronous writes
  if (version === '0.8.0' || version === '0.8.1') return store.flush();
  return store.dispose();
}

export function parseSums(text) {
  const records = new Map();
  for (const line of text.replace(/\r?\n$/u, '').split(/\r?\n/u)) {
    const match = /^([0-9a-f]{64})  ([\w.-]+(?:\/[\w.-]+)*)$/u.exec(line);
    assert(match, 'invalid checksum record');
    assert(!records.has(match[2]), 'duplicate checksum record');
    records.set(match[2], match[1]);
  }
  return Object.fromEntries(records);
}

export function verifyCandidate(pinned, manifest, actual) {
  verifyTree(pinned, manifest);
  verifyTree(manifest, actual);
}

// Only used inside a fresh rehearsal directory. Never replace a host-managed DSH folder.
export function activateFixture(dir, check, boot) {
  const path = name => join(dir, name);
  const active = path('plugin');
  const backup = path('previous');
  assert(!existsSync(backup), 'previous backup exists');
  assert(!existsSync(path('rejected')), 'rejected build exists');
  check(path('next'));
  renameSync(active, backup);
  try {
    renameSync(path('next'), active);
    boot();
  } catch (error) {
    if (existsSync(active)) renameSync(active, path('rejected'));
    renameSync(backup, active);
    throw error;
  }
}

const previousBetas = ['0.9.1-beta.1', '0.9.2-beta.2', '0.9.2-beta.3', '0.9.3-beta.1', '0.9.3-beta.2', '0.9.3-beta.3', '0.9.3-beta.4', '0.9.3-beta.5', '0.9.3-beta.6', '0.9.3-beta.7', '0.9.3-beta.8', '0.9.3-beta.9', '0.9.3-beta.10', '0.9.3-beta.11', '0.9.3-beta.12', '0.9.3-beta.13', '0.9.3-beta.14', '0.9.3-beta.15', '0.9.3-rc.1', '0.9.3-rc.2', '0.9.3-rc.3', '0.9.3-rc.4', '0.9.3-rc.5', '0.9.3-rc.6', '0.9.3-rc.7', '0.9.3-rc.8'];
export function lacksFailover(version) {
  return version === '0.7.0' || version === '0.7.2';
}

// Advice for an explicit rollback target, not an installer and never a live profile probe.
export function checkRollback(version) {
  assert(Object.hasOwn(baselineVersions, version) || previousBetas.includes(version),
    'Unverified rollback target / 未验证的回退目标: ' + version);
  assert(!lacksFailover(version),
    'Cannot preserve autoFailoverEnabled on write / 旧版写入会丢失自动切号偏好，请优先使用 0.8.2');
  return version;
}
