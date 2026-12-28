'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHash, webcrypto } = require('node:crypto');

const ORIGIN = 'https://pfifi.com';
const REDIRECT = 'https://example-extension-id.extensions.allizom.org/';

function harness({ respond, answer } = {}) {
  const requests = [];
  const stored = {};
  const flows = [];
  const browser = {
    storage: { local: {
      async get(key) { return key in stored ? { [key]: stored[key] } : {}; },
      async set(values) { Object.assign(stored, values); },
      async remove(key) { delete stored[key]; },
    } },
    identity: {
      getRedirectURL: () => REDIRECT,
      async launchWebAuthFlow({ url }) {
        flows.push(new URL(url));
        const state = new URL(url).searchParams.get('state');
        return answer ? answer(state) : `${REDIRECT}?code=example-code&state=${state}`;
      },
    },
  };
  let issued = 0;
  async function fetcher(url, init) {
    const request = { url, method: init.method || 'GET', headers: init.headers, body: init.body, credentials: init.credentials };
    requests.push(request);
    const custom = await respond?.(request);
    const [status, body] = custom || (() => {
      if (url === `${ORIGIN}/oauth/register`) return [201, { client_id: 'example-client' }];
      if (url === `${ORIGIN}/oauth/token`) {
        issued += 1;
        return [200, { access_token: `access-${issued}`, refresh_token: `refresh-${issued}`, expires_in: 900 }];
      }
      return [200, {}];
    })();
    return { ok: status < 300, status, headers: new Headers(), async json() { return body; } };
  }
  const scope = vm.createContext({ URL, URLSearchParams, AbortController, TextEncoder, Uint8Array, btoa, crypto: webcrypto, setTimeout, clearTimeout });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../core/pf-client.js'), 'utf8'), scope);
  return { client: scope.FinancialStatementDownloader.pfClient.createPfClient({ fetcher, browser }), requests, stored, flows };
}

test('signs in with a proof key and keeps tokens out of storage', async () => {
  const { client, requests, stored, flows } = harness();
  await Promise.all([client.connect(), client.connect()]);
  assert.equal(client.connected(), true);
  assert.equal(flows.length, 1);
  const asked = flows[0].searchParams;
  assert.equal(asked.get('code_challenge_method'), 'S256');
  assert.equal(asked.get('scope'), 'finance:read finance:write');
  const exchange = new URLSearchParams(requests.find((request) => request.url.endsWith('/oauth/token')).body);
  assert.equal(createHash('sha256').update(exchange.get('code_verifier')).digest('base64url'), asked.get('code_challenge'));
  assert.equal(JSON.stringify(stored), JSON.stringify({ 'fsd:pf:client': { id: 'example-client', redirectUri: REDIRECT } }));
  assert.ok(requests.every((request) => request.credentials === 'omit'));
});

test('refuses an answer that belongs to another request, another issuer, or another address', async () => {
  for (const answer of [
    () => `${REDIRECT}?code=example-code&state=other`,
    (state) => `${REDIRECT}?code=example-code&state=${state}&iss=https://example.test`,
    (state) => `https://example.test/?code=example-code&state=${state}`,
  ]) {
    const { client, requests } = harness({ answer });
    await assert.rejects(client.connect(), /did not match/);
    assert.equal(client.connected(), false);
    assert.ok(!requests.some((request) => request.url.endsWith('/oauth/token')));
  }
});

test('a closed sign-in window registers again next time, because pf may have forgotten this browser', async () => {
  let closed = true;
  const { client, requests } = harness({ answer(state) {
    if (closed) throw new Error('User cancelled');
    return `${REDIRECT}?code=example-code&state=${state}`;
  } });
  await assert.rejects(client.connect(), (error) => error.code === 'pf_sign_in');
  closed = false;
  await client.connect();
  assert.equal(requests.filter((request) => request.url.endsWith('/oauth/register')).length, 2);
});

test('requests that find the token refused share one refresh', async () => {
  const { client, requests } = harness({ respond: (request) => (
    request.headers.Authorization === 'Bearer access-1' ? [401, { message: 'Unauthenticated.' }]
      : request.url.includes('/finance/accounts') ? [200, { accounts: [{ acct_id: 7, acct_name: 'Example' }], next_cursor: null }] : null) });
  await client.connect();
  const [first, second] = await Promise.all([client.accounts(), client.accounts()]);
  assert.equal(first[0].id, 7);
  assert.equal(second[0].name, 'Example');
  const refreshes = requests.filter((request) => String(request.body).includes('grant_type=refresh_token'));
  assert.equal(refreshes.length, 1);
});

test('a refused refresh ends the connection, and a disconnect during a refresh is final', async () => {
  let refuse = true;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const respond = async (request) => {
    if (String(request.body).includes('grant_type=refresh_token')) {
      if (refuse) return [400, { error: 'invalid_grant' }];
      await held;
      return [200, { access_token: 'late', refresh_token: 'late', expires_in: 900 }];
    }
    return request.headers.Authorization ? [401, {}] : null;
  };
  const refused = harness({ respond });
  await refused.client.connect();
  await assert.rejects(refused.client.accounts(), (error) => error.code === 'pf_sign_in');
  assert.equal(refused.client.connected(), false);

  refuse = false;
  const cut = harness({ respond });
  await cut.client.connect();
  const pending = cut.client.accounts();
  await new Promise(setImmediate);
  cut.client.disconnect();
  release();
  await assert.rejects(pending, (error) => error.code === 'pf_sign_in');
  assert.equal(cut.client.connected(), false);
});

test('an upload goes only to pf, without the access token, and its receipt is checked', async () => {
  const bytes = new TextEncoder().encode('%PDF-example');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const ticket = (url) => (request) => (request.url.endsWith('/uploads/tickets')
    ? [201, { tickets: [{ staged_reference: 'stg_example', upload: { url } }] }]
    : request.method === 'PUT' ? [201, { sha256: digest }] : null);
  const good = harness({ respond: ticket(`${ORIGIN}/api/agent/v1/transfers/xfr_example?signature=example`) });
  await good.client.connect();
  assert.equal(await good.client.upload(bytes, 'example.pdf', 'finance_statement'), 'stg_example');
  const put = good.requests.find((request) => request.method === 'PUT');
  assert.equal(put.headers.Authorization, undefined);
  assert.equal(put.headers['Content-Type'], 'application/octet-stream');

  const elsewhere = harness({ respond: ticket('https://example.test/upload') });
  await elsewhere.client.connect();
  await assert.rejects(elsewhere.client.upload(bytes, 'example.pdf', 'finance_statement'), /unusable/);
  assert.ok(!elsewhere.requests.some((request) => request.method === 'PUT'));
});

test('only a missing statement permission gets setup guidance, without refreshing or retrying', async () => {
  const { client, requests } = harness({ respond: ({ url }) => url.endsWith('/compare')
    ? [403, { reason: 'missing_permission', detail: 'finance.accounts.detail', message: 'Operation unavailable.' }]
    : url.endsWith('/accounts') ? [403, { reason: 'missing_scope', message: 'Scope required.' }] : null });
  await client.connect();
  await assert.rejects(client.compare({}), { status: 403, message: /check.*pf account.*Accounts: detailed view/i });
  await assert.rejects(client.accounts(), { status: 403, message: 'Scope required.' });
  assert.ok(client.connected());
  assert.equal(requests.filter(({ url }) => url.endsWith('/compare')).length, 1);
  assert.equal(requests.filter(({ url }) => url.endsWith('/oauth/token')).length, 1);
});

test('a pf without the missing-statements API says so', async () => {
  const { client } = harness({ respond: (request) => (request.url.endsWith('/compare') ? [404, { message: 'Not Found' }] : null) });
  await client.connect();
  await assert.rejects(client.compare({}), /does not support finding missing statements yet/);
});

test('several files share one ticket request, and none carries the access token', async () => {
  const digest = (body) => createHash('sha256').update(body).digest('hex');
  const { client, requests } = harness({ respond({ url, method, body }) {
    if (url.endsWith('/finance/uploads/tickets')) {
      return [200, { tickets: JSON.parse(body).files.map((file, index) => ({ staged_reference: `stg_${index}`, upload: { url: `${ORIGIN}/transfer/${index}` } })) }];
    }
    if (method === 'PUT') return [200, { sha256: digest(body) }];
    if (url.endsWith('/finance/receipt-coverage/compare')) return [404, {}];
    return null;
  } });
  await client.connect();
  const files = [1, 2].map((byte) => ({ bytes: new Uint8Array([byte]), filename: `${byte}.json` }));
  const tickets = await client.tickets(files, 'finance_import');
  assert.equal(await client.put(tickets[1]), 'stg_1');
  const put = requests.find((request) => request.method === 'PUT');
  assert.equal(put.headers.Authorization, undefined);
  assert.equal(requests.filter((request) => request.url.endsWith('/tickets')).length, 1);
  await assert.rejects(client.compareReceipts('doordash.com', ['1']), /does not support/);
});

test('a GCX Cash page needs a confirmed snapshot import', async () => {
  let accepted = false;
  const { client } = harness({ respond({ url, method, body }) {
    if (!url.endsWith('/finance/gift-card-snapshot-imports')) return null;
    assert.equal(method, 'POST');
    assert.deepEqual(JSON.parse(body), { staged_reference: 'stg_example', apply: true });
    return accepted ? [201, { mode: 'applied', status: 'received', duplicate: false }] : [200, { mode: 'dry-run', status: 'ready' }];
  } });
  await client.connect();
  await assert.rejects(client.importCashSnapshot('stg_example'), /did not confirm/);
  accepted = true;
  assert.equal((await client.importCashSnapshot('stg_example')).duplicate, false);
});
