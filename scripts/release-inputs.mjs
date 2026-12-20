import assert from 'node:assert/strict';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, runtime, docs, previews } from './release-policy.mjs';


// Derive the reviewed release body from the same bytes as the packaged changelog.
export function releaseNotes(changelog, version) {
  const [, current, ...older] = changelog.replaceAll('\r\n', '\n').split(/^## /mu);
  const prefix = version + ' ';
  assert(current?.startsWith(prefix) && !older.some(section => section.startsWith(prefix)),
    'expected exactly one current release section at the top');
  assert(current.split('\n').slice(1).join('\n').trim(), 'empty release notes');
  return '## ' + current.trimEnd() + '\n';
}

export function checkCopy(files, version, lane) {
  for (const file of ['README.md', 'README.en.md']) {
    assert(files[file].split('\n')[0].endsWith('(v' + version + ')'), 'outdated heading: ' + file);
    if (lane === 'stable') assert(!/本地候选版|未发布|本仓库测试版|private release candidate|local candidate|not published/iu.test(files[file]), file);
  }
  const heading = files['CHANGELOG.md'].split('\n').find(line => line.startsWith('## '));
  assert(heading?.startsWith('## ' + version + ' '), 'outdated changelog');
  if (lane === 'stable') assert(!/候选|private|unpublished/iu.test(heading));
}

// Pack and preflight must agree on the exact bytes of this checkout.
export function releaseInputs(root, pkg, lane) {
  const read = name => readFileSync(join(root, name), 'utf8').replaceAll('\r\n', '\n');
  // Copy only individually reviewed files. Never pack the working directory.
  const files = [...Object.keys(runtime), ...docs, ...(lane === 'stable' ? previews : [])];
  const { scripts, ...metadata } = pkg;
  const manifest = { ...metadata, files };
  const inputs = new Map();
  for (const name of [...files, 'package.json']) {
    assert(/^[\w.-]+(?:\/[\w.-]+)*$/u.test(name) && !name.split('/').includes('..'));
    let source = root;
    for (const part of name.split('/')) {
      source = join(source, part);
      assert(!lstatSync(source).isSymbolicLink(), name);
    }
    const image = name.endsWith('.png');
    let data = image ? readFileSync(source) : read(name);
    if (name === 'package.json') data = JSON.stringify(manifest, null, 2) + '\n';
    if (lane !== 'stable' && name === 'README.md') {
      data = data.replace(/## 合成界面预览\n[\s\S]*?(?=## 核心特性)/u, '');
      assert(!data.includes('](assets/'), 'preview references in private build');
    }
    if (!image) assert(!/[a-z]:[\\/]+(?:Users|CodexWork)[\\/]|\/(?:Users|home)\/[^/\s]+\/|BEGIN (?:RSA |EC )?PRIVATE KEY/iu.test(data), name);
    if (name in runtime) assert.equal(digest(data), runtime[name], 'unreviewed runtime drift: ' + name);
    if (image) {
      const approved = {
        'assets/screenshot-settings.png': 'f5f0873e005bd5c4e6adc788390016aa9c5d6f4b3fe97cd309d1efe81b4fb770',
        'assets/screenshot-status-bar.png': '3474ccb84e50929fe3b8646e2cd71d6bb9b526916fa64c96759cf185b2ad763b',
      };
      assert.equal(digest(data), approved[name], 'unreviewed preview: ' + name);
    }
    inputs.set(name, data);
  }
  return inputs;
}
