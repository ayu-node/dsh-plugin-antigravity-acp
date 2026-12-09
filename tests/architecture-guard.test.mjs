import assert from 'node:assert/strict';
import test from 'node:test';
import { checkSourceConstraints, runConstraintChecks } from '../scripts/lint-constraints.mjs';

test('architecture guard: 全仓库可执行架构与合规约束检查通过', () => {
  const result = runConstraintChecks();
  assert.equal(result.ok, true, `架构守卫发现违规:\n${result.errors.join('\n')}`);
  assert.ok(result.checkedFiles >= 30, '应覆盖全部 lib/、scripts/ 与 src/client/ 源码文件');
});

test('architecture guard: 静态约束能真实拦截常见违规模式', () => {
  const badBackend = [
    "import axios from 'axios';",
    "import { foo } from './foo';",
    'var leaked = 1;',
    'export default function bad() { return eval("1+1"); }',
    'const cid = "1234567890-abcdef1234567890abcdef.apps.googleusercontent.com";',
  ].join('\n');

  const backendErrors = checkSourceConstraints('lib/fake.js', badBackend);
  assert.ok(backendErrors.some((e) => e.includes('[zero-deps]')));
  assert.ok(backendErrors.some((e) => e.includes('[esm-ext]')));
  assert.ok(backendErrors.some((e) => e.includes('[js-style]') && e.includes('var')));
  assert.ok(backendErrors.some((e) => e.includes('[js-style]') && e.includes('export default')));
  assert.ok(backendErrors.some((e) => e.includes('[js-safety]')));
  assert.ok(backendErrors.some((e) => e.includes('[compliance]')));

  const badClient = [
    "import React from 'react';",
    "const x = require('tailwindcss');",
  ].join('\n');
  const clientErrors = checkSourceConstraints('src/client/fake.js', badClient, { isClient: true });
  assert.ok(clientErrors.some((e) => e.includes('[client-isolation]') && e.includes('ES import')));
  assert.ok(clientErrors.some((e) => e.includes('[client-isolation]') && e.includes('require()')));
  assert.ok(clientErrors.some((e) => e.includes('Tailwind')));

  const badRoute = 'export function registerBad(fetchReg) { fetchReg.register({ path: "/x" }); }';
  const routeErrors = checkSourceConstraints('lib/api/routes/bad.js', badRoute, { isRoute: true });
  assert.ok(routeErrors.some((e) => e.includes('[route-lifecycle]')));
});
