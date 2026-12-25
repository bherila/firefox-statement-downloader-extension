'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { amz } = require('../scripts/build.js');

const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31];
const source = fs.readFileSync(path.join(__dirname, '../core/pf-imports.js'), 'utf8');

function block(overrides = {}) {
  return { block: 0, account_name: 'Example account', account_number_last4: '0001', number_key: 'key-a',
    account: { status: 'matched', method: 'account_number', matched: { acct_id: 7 }, candidates: [] }, transactions: { new: 2 }, ...overrides };
}

function preview(overrides = {}) {
  return { preview_id: 'sip_example', status: 'ready', apply_ready: true, confirm: 'digest', clean: true, warnings: [],
    verification: { passed: true }, statement: { period_start: '2025-01-01', period_end: '2025-01-31' }, accounts: [block()], ...overrides };
}

const unmatched = (key = 'key-a') => preview({ clean: false, apply_ready: false, confirm: null, status: 'needs_review',
  warnings: [{ code: 'account_unmatched', severity: 'blocking', message: 'Choose an account.' }],
  accounts: [block({ number_key: key, account: { status: 'unmatched', method: null, matched: null, candidates: [{ acct_id: 7 }] } })] });
const linked = preview({ accounts: [block({ account: { status: 'matched', method: 'confirmed_link', matched: { acct_id: 7 }, candidates: [] } })] });

function harness(previews) {
  const calls = [];
  let uploads = 0;
  const client = {
    async upload(bytes, filename, purpose) { uploads += 1; calls.push(['upload', filename, purpose]); return `stg_${uploads}`; },
    async preview(reference, hints) { calls.push(['preview', reference, JSON.stringify(hints)]); return typeof previews === 'function' ? previews(reference, calls) : previews; },
    async apply(id, confirm) { calls.push(['apply', id, confirm]); return { status: 'applied' }; },
    async queue(...input) { calls.push(['queue', ...input]); return { job_id: 1 }; },
    async linkPrintedNumber(...input) { calls.push(['link', ...input]); },
  };
  const scope = vm.createContext({ URL, Uint8Array, FinancialStatementDownloader: {} });
  vm.runInContext(source, scope);
  const imports = scope.FinancialStatementDownloader.pfImports.createPfImports(client, { retry: (operation) => operation() });
  const send = (extra = {}) => imports.importStatement({ bytes: vm.runInContext(`new Uint8Array(${JSON.stringify(extra.bytes || PDF)})`, scope),
    filename: 'example.pdf', title: 'Example', accountIds: [7] });
  return { imports, send, calls, kinds: () => calls.map(([kind]) => kind) };
}

test('a clean statement is imported with the digest pf gave', async () => {
  const { send, calls } = harness(preview());
  assert.equal((await send()).outcome, 'imported');
  assert.deepEqual(calls.at(-1), ['apply', 'sip_example', 'digest']);
});

test('anything pf does not call clean waits, however ready it looks', async () => {
  for (const waiting of [
    preview({ clean: false }), preview({ clean: undefined }), preview({ confirm: null }), preview({ apply_ready: false }), unmatched(),
  ]) {
    const { send, kinds } = harness(waiting);
    const result = await send();
    assert.equal(result.outcome, 'waiting');
    assert.ok(!kinds().includes('apply'));
    assert.ok(!JSON.stringify(result).includes('digest'), 'the approval digest stays in the background');
  }
});

test('a format pf cannot parse, or a file that is no PDF, goes to the import queue', async () => {
  const unknown = harness({ status: 'unsupported', fallback: { job_type: 'finance_transactions' } });
  assert.equal((await unknown.send()).outcome, 'queued');
  assert.deepEqual(unknown.calls.at(-1), ['queue', 'stg_1', 'finance_statement', 'finance_transactions', 7]);

  const text = harness(() => { throw new Error('must not preview'); });
  assert.equal((await text.send({ bytes: [65, 66, 67] })).outcome, 'queued');
  assert.deepEqual(text.calls, [['upload', 'example.pdf', 'finance_import'], ['queue', 'stg_1', 'finance_import', 'finance_transactions', 7]]);
});

test('one answer about an account settles every waiting statement that prints the same number', async () => {
  let learned = false;
  const { imports, send, calls } = harness((reference) => {
    if (reference === 'stg_3') return unmatched('key-b');
    return learned || calls.some(([kind]) => kind === 'link') ? linked : unmatched();
  });
  const first = await send();
  await send();
  await send();
  const result = await imports.approve(first.item.id, { 0: 7 });
  learned = true;
  assert.equal(result.outcome, 'imported');
  assert.deepEqual([...result.others].map((one) => one.outcome), ['imported']);
  assert.deepEqual(calls.filter(([kind]) => kind === 'link'), [['link', 'sip_example', 0, 7]]);
  assert.equal(imports.waiting(), 1);
});

test('choosing an account does not approve a warning the owner has not seen', async () => {
  const { imports, send, calls, kinds } = harness(() => (calls.some(([kind]) => kind === 'link')
    ? { ...linked, clean: false, warnings: [{ code: 'period_overlaps_existing_statement', severity: 'warning', message: 'Overlaps.' }] } : unmatched()));
  const first = await send();
  const answered = await imports.approve(first.item.id, { 0: 7 });
  assert.equal(answered.outcome, 'waiting');
  assert.ok(!kinds().includes('apply'));
  assert.equal(answered.item.warnings[0].message, 'Overlaps.');
  assert.equal((await imports.approve(first.item.id, {})).outcome, 'imported');
});

test('an account with no printed number is chosen for this statement only', async () => {
  const anonymous = (matched) => preview({ clean: false, accounts: [block({ number_key: null, account: matched
    ? { status: 'matched', method: 'explicit', matched: { acct_id: 9 }, candidates: [] } : { status: 'unmatched', method: null, matched: null, candidates: [] } })] });
  const { imports, send, calls, kinds } = harness((reference) => anonymous(calls.filter(([kind, ref]) => kind === 'preview' && ref === reference).length > 1));
  const first = await send();
  await assert.rejects(imports.approve(first.item.id, {}), /Choose a pf account/);
  assert.equal((await imports.approve(first.item.id, { 0: 9 })).outcome, 'imported');
  assert.ok(!kinds().includes('link'));
  assert.equal(calls.filter(([kind]) => kind === 'preview').at(-1)[2], JSON.stringify([{ block: 0, account_id: 9 }]));
});

function background({ allowed = true } = {}) {
  let handler;
  let removed;
  const calls = [];
  const client = {
    connected: () => true, async connect() { calls.push('connect'); }, disconnect() { calls.push('disconnect'); },
    async compare(body) { calls.push(body); return { accounts: [], documents: [] }; },
    async linkSiteAccount(...input) { calls.push(input); },
  };
  const browser = {
    runtime: { getURL: (value) => `moz-extension://example/${value}`, onMessage: { addListener(fn) { handler = fn; } }, async openOptionsPage() {} },
    permissions: { async contains() { return allowed; }, onRemoved: { addListener(fn) { removed = fn; } } },
  };
  vm.runInNewContext(source, { URL, Uint8Array, browser, async fetch(url) { calls.push(['fetch', url]); return { ok: false, status: 500 }; },
    FinancialStatementDownloader: { amz, pfClient: { ORIGIN: 'https://pfifi.com', createPfClient: () => client },
      importClient: { async withRateLimitRetry(operation) { return operation(); } } } });
  return { handler, removed: (value) => removed(value), calls };
}

const page = { url: 'https://digitalservices.fidelity.com/navigate/ent-documentcenter/example', frameId: 0, tab: { id: 1 } };

test('only the settings page and supported documents pages reach pf, and the page cannot name its site', async () => {
  const { handler, calls } = background();
  for (const sender of [{ ...page, url: 'https://example.test/' }, { ...page, frameId: 1 }, { ...page, tab: { id: 1, incognito: true } },
    { ...page, url: `${amz.origin}/your-orders/orders` }]) {
    assert.equal(handler({ action: 'pfCompare', accounts: [], documents: [] }, sender), undefined);
  }
  assert.equal(handler({ action: 'pfImportStatement' }, { url: 'moz-extension://example/options.html' }), undefined);
  assert.equal(handler({ action: 'pfDisconnect' }, page), undefined);
  await handler({ action: 'pfCompare', site: 'etrade', accounts: [], documents: [] }, page);
  assert.equal(calls[0].site, 'fidelity');
});

test('without site access nothing connects, and losing it ends the connection', async () => {
  const without = background({ allowed: false });
  const answer = await without.handler({ action: 'pfConnect' }, page);
  assert.equal(answer.needsAccess, true);
  assert.deepEqual(without.calls, []);
  const { removed, calls } = background();
  removed({ origins: ['https://pfifi.com/*'] });
  assert.deepEqual(calls, ['disconnect']);
});

test('the background reads only Coinbase’s own report storage', async () => {
  const { handler, calls } = background();
  const coinbase = { ...page, url: 'https://accounts.coinbase.com/statements/pro' };
  const ask = (url, sender) => handler({ action: 'pfImportStatement', filename: 'example.pdf', url }, sender);
  assert.equal((await ask('https://example.test/report.pdf', coinbase)).ok, false);
  assert.equal((await ask(`${amz.reportsOrigin}/report.pdf`, page)).ok, false);
  assert.equal(calls.length, 0);
  const refused = await ask(`${amz.reportsOrigin}/report.pdf`, coinbase);
  assert.match(refused.error, /HTTP 500/);
  assert.equal(refused.status, 500, 'the page needs the status to know when to stop');
  assert.equal(calls.length, 1);
});

test('review priority recognizes the first account block without disclosing warning context', async () => {
  const warning = { severity: 'info', message: 'Review this entry.', context: { block: 0, detail: 'private detail' } };
  const { send } = harness(preview({ clean: false, warnings: [warning] }));
  const { item } = await send();
  assert.equal(item.accountWarning, true);
  assert.ok(!JSON.stringify(item).includes('private detail'));
});

test('only confirmed duplicate counts get a short message, keeping account numbers out of the label', async () => {
  const warnings = [
    { code: 'duplicates_detected', severity: 'info', message: 'Verbose notice', context: { block: 0, count: 2 } },
    { code: 'possible_duplicates', severity: 'warning', message: 'Check these trades.', context: { block: 0, count: 1 } },
  ];
  const { send } = harness(preview({ clean: false, warnings }));
  const { item } = await send();
  assert.equal(item.warnings[0].message, '2 transactions already in the ledger will be skipped.');
  assert.equal(item.warnings[1].message, 'Check these trades.');
  const multi = harness(preview({ clean: false, warnings, accounts: [block(), block({ block: 1 })] }));
  assert.equal((await multi.send()).item.warnings[0].message, 'Verbose notice');
});
