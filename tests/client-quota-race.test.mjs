import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

test('a quota response from before account switch cannot repopulate the new account', async () => {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const original = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8');
  const marker = 'return { inject, apply };';
  assert.ok(original.includes(marker));
  const source = original.replace(marker, 'return { inject, apply, quotaTest: { syncQuotaAccount, loadSharedQuota, getState: () => ({ id: sharedQuotaAccountId, cache: sharedQuotaCache }) } };');
  let client;
  const requests = [];
  runInNewContext(source, {
    window: { __ModuleLoader__: { load: (spec) => {
      client = spec.factory((name) => name === 'react' ? { createElement: () => null } : {});
    } } },
    fetch: () => new Promise((resolve) => requests.push(resolve)),
  });
  client.quotaTest.syncQuotaAccount('account-A');
  const oldRequest = client.quotaTest.loadSharedQuota(true);
  client.quotaTest.syncQuotaAccount('account-B');
  requests[0]({
    ok: true,
    json: async () => ({
      ok: true,
      accountId: 'account-A',
      quota: { rows: [{ group: 'gemini', period: 'fiveHours', remaining: 77 }], updatedAt: new Date().toISOString() },
    }),
  });
  const result = await oldRequest;
  assert.equal(result.discarded, true);
  assert.equal(client.quotaTest.getState().id, 'account-B');
  assert.equal(client.quotaTest.getState().cache, null);
});

test('startup account discovery rejects a late response for a different account', async () => {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const original = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8');
  let client;
  const requests = [];
  runInNewContext(original.replace(
    'return { inject, apply };',
    'return { inject, apply, quotaTest: { syncQuotaAccount, loadSharedQuota, getState: () => ({ id: sharedQuotaAccountId, cache: sharedQuotaCache }) } };',
  ), {
    window: { __ModuleLoader__: { load: (spec) => {
      client = spec.factory((name) => name === 'react' ? { createElement: () => null } : {});
    } } },
    fetch: () => new Promise((resolve) => requests.push(resolve)),
  });
  const pending = client.quotaTest.loadSharedQuota(true);
  client.quotaTest.syncQuotaAccount('account-B');
  requests[0]({
    ok: true,
    json: async () => ({
      ok: true, accountId: 'account-A',
      quota: { rows: [{ group: 'gemini', period: 'fiveHours', remaining: 77 }], updatedAt: new Date().toISOString() },
    }),
  });
  assert.equal((await pending).discarded, true);
  assert.equal(client.quotaTest.getState().id, 'account-B');
  assert.equal(client.quotaTest.getState().cache, null);
  const current = client.quotaTest.loadSharedQuota(true);
  requests[1]({
    ok: true,
    json: async () => ({
      ok: true, accountId: 'account-B',
      quota: { rows: [{ group: 'gemini', period: 'fiveHours', remaining: 55 }], updatedAt: new Date().toISOString() },
    }),
  });
  assert.equal((await current).discarded, undefined);
  assert.equal(client.quotaTest.getState().cache.rows[0].remaining, 55);
});

test('late empty/discarded response after account switch is silently discarded without throwing', async () => {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const original = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8');
  let client;
  const requests = [];
  runInNewContext(original.replace(
    'return { inject, apply };',
    'return { inject, apply, quotaTest: { syncQuotaAccount, loadSharedQuota, getState: () => ({ id: sharedQuotaAccountId, cache: sharedQuotaCache }) } };',
  ), {
    window: { __ModuleLoader__: { load: (spec) => {
      client = spec.factory((name) => name === 'react' ? { createElement: () => null } : {});
    } } },
    fetch: () => new Promise((resolve) => requests.push(resolve)),
  });
  client.quotaTest.syncQuotaAccount('account-A');
  const pending = client.quotaTest.loadSharedQuota(true);
  client.quotaTest.syncQuotaAccount('account-B');
  requests[0]({
    ok: true,
    json: async () => ({ ok: true, accountId: 'account-A', quota: null, discarded: true }),
  });
  const result = await pending;
  assert.equal(result.discarded, true);
  assert.equal(client.quotaTest.getState().id, 'account-B');
});

test('an explicit authentication rejection clears the shared quota snapshot', async () => {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const original = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8');
  let client;
  const requests = [];
  runInNewContext(original.replace(
    'return { inject, apply };',
    'return { inject, apply, quotaTest: { syncQuotaAccount, loadSharedQuota, getState: () => ({ id: sharedQuotaAccountId, cache: sharedQuotaCache }) } };',
  ), {
    window: { __ModuleLoader__: { load: (spec) => {
      client = spec.factory((name) => name === 'react' ? { createElement: () => null } : {});
    } } },
    fetch: () => new Promise((resolve) => requests.push(resolve)),
  });
  client.quotaTest.syncQuotaAccount('account-A');
  const first = client.quotaTest.loadSharedQuota(true);
  requests[0]({ ok: true, json: async () => ({
    ok: true, accountId: 'account-A',
    quota: { rows: [{ group: 'gemini', period: 'fiveHours', remaining: 77 }], updatedAt: new Date().toISOString() },
  }) });
  await first;
  assert.equal(client.quotaTest.getState().cache.rows[0].remaining, 77);

  const rejected = client.quotaTest.loadSharedQuota(true);
  requests[1]({ ok: true, json: async () => ({
    ok: true, accountId: 'account-A', quota: null, authRequired: true,
  }) });
  const result = await rejected;
  assert.equal(result.authRequired, true);
  assert.equal(client.quotaTest.getState().cache, null);
});
