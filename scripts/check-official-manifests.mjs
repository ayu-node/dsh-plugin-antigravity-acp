import {
  MAX_CLI_DOWNLOAD_BYTES,
  OFFICIAL_MANIFEST_BASE,
  officialCliTarget,
  parseOfficialCliManifest,
} from '../lib/agy-binary.js';
import { isMainModule } from './build-client.mjs';

export const OFFICIAL_MANIFEST_TARGETS = [
  ['win32', 'x64'],
  ['win32', 'arm64'],
  ['darwin', 'arm64'],
  ['darwin', 'x64'],
  ['linux', 'x64'],
  ['linux', 'arm64'],
];

/** Check every official manifest and optionally probe its download URL without downloading the CLI. */
export async function checkOfficialManifests({
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
  verifyDownloadHead = true,
} = {}) {
  const checked = [];
  const failures = [];

  for (const [platform, arch] of OFFICIAL_MANIFEST_TARGETS) {
    const target = officialCliTarget(platform, arch);
    const item = { platform, arch, target, version: '', url: '', status: 'failed' };
    checked.push(item);
    let stage = 'manifest';
    try {
      const manifestResponse = await fetchImpl(`${OFFICIAL_MANIFEST_BASE}/${target}.json`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!manifestResponse.ok) throw new Error(`manifest HTTP ${manifestResponse.status}`);

      stage = 'parse';
      const manifest = await manifestResponse.json();
      const release = parseOfficialCliManifest(manifest, platform, arch);
      if (!release) throw new Error('official manifest format, version, SHA-512, or download source is unsupported');
      item.version = release.version;
      item.url = release.url;

      if (verifyDownloadHead) {
        stage = 'download';
        let response = await fetchImpl(release.url, {
          method: 'HEAD',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.status === 405) {
          await response.body?.cancel?.();
          response = await fetchImpl(release.url, {
            method: 'GET',
            headers: { Range: 'bytes=0-0' },
            signal: AbortSignal.timeout(timeoutMs),
          });
        }
        try {
          if (!response.ok) throw new Error(`download HTTP ${response.status}`);
          const rawRange = response.headers?.get?.('content-range');
          const rangeTotal = typeof rawRange === 'string' ? /\/(\d+)\s*$/u.exec(rawRange)?.[1] : undefined;
          const rawLength = rangeTotal ?? response.headers?.get?.('content-length');
          if (rawLength !== null && rawLength !== undefined) {
            const length = Number(rawLength);
            if (!Number.isSafeInteger(length) || length < 0) {
              throw new Error(`invalid content-length: ${rawLength}`);
            }
            if (length > MAX_CLI_DOWNLOAD_BYTES) {
              throw new Error(`download content-length exceeds 512 MiB: ${length}`);
            }
          }
        } finally {
          await response.body?.cancel?.();
        }
      }
      item.status = 'ok';
    } catch (err) {
      failures.push({ platform, arch, target, stage, message: err?.message || String(err) });
    }
  }
  return { ok: failures.length === 0, checked, failures };
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const result = await checkOfficialManifests();
  for (const item of result.checked) {
    console.log(`${item.target}: ${item.status}${item.version ? ` (v${item.version})` : ''}`);
  }
  if (!result.ok) {
    for (const failure of result.failures) {
      console.error(`${failure.target} [${failure.stage}]: ${failure.message}`);
    }
    process.exit(1);
  }
}
