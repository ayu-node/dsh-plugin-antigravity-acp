import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function checkFiles(root, paths) {
  assert(paths.length && paths.includes('scripts/release-source.json'));
  assert.deepEqual(paths, [...new Set(paths)].sort(), 'expected sorted, unique paths');
  assert.equal(new Set(paths.map(p => p.toLowerCase())).size, paths.length);
  for (const path of paths) {
    assert(/^[\w.-]+(?:\/[\w.-]+)*$/u.test(path) && !/^(dist|node_modules|\.git|\.agents)\//iu.test(path));
    let current = root;
    for (const part of path.split('/')) {
      assert(part !== '.' && part !== '..');
      current = join(current, part);
      assert(!lstatSync(current).isSymbolicLink(), 'source link: ' + path);
    }
    assert(lstatSync(current).isFile(), 'not a regular file: ' + path);
  }
}

export function checkIndex(paths, tracked, dirty) {
  // The repository rule is versioned but is not a build input or part of the portable snapshot.
  const expected = new Set([...paths, '.agents/rules/project-context.md']);
  const missing = [...expected].filter(p => !tracked.includes(p));
  const extra = tracked.filter(p => !expected.has(p));
  assert(!missing.length && !extra.length && !dirty,
    'release blocked: missing from Git=' + missing.length + ', unexpected=' + extra.length + ', dirty=' + dirty);
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  const root = resolve(import.meta.dirname, '..');
  const paths = JSON.parse(readFileSync(join(root, 'scripts/release-source.json')));
  checkFiles(root, paths);
  if (process.argv.length === 2) {
    const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args],
      { cwd: root, windowsHide: true, encoding: 'utf8' });
    const tracked = git('ls-files', '-z').split('\0').filter(Boolean);
    checkIndex(paths, tracked, Boolean(git('status', '--porcelain=v1', '--untracked-files=all')));
    console.log('PASS clean Git tree', tracked.length);
  } else {
    assert.deepEqual(process.argv.slice(2), ['--snapshot']);
    console.log('PASS portable source inputs', paths.length, '(no Git certification)');
  }
}
