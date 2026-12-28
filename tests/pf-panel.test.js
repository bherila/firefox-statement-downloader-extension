'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const files = ['core/runtime.js', 'core/batch.js', 'core/pf-sync.js', 'core/pf-panel.js'];
const flush = async () => { for (let turn = 0; turn < 60; turn += 1) await new Promise(setImmediate); };

function harness({ answers, listing, download }) {
  const { document } = parseHTML('<html><body><div class="pf"></div></body></html>');
  const messages = [];
  const browser = { runtime: { async sendMessage(message) {
    messages.push(message);
    const answer = answers[message.action];
    return { ok: true, ...(typeof answer === 'function' ? await answer(message) : answer) };
  } } };
  const scope = vm.createContext({ document, browser, URL, Uint8Array, setTimeout, clearTimeout, location: { origin: 'https://site.example.test' } });
  for (const file of files) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), scope);
  const FSD = scope.FinancialStatementDownloader;
  FSD.sleep = async () => {};
  // The module captured nothing at load time, so the fake pace applies.
  const { importStatements } = FSD.pfSync;
  FSD.pfSync.importStatements = (input) => importStatements({ ...input, sleep: async () => {} });
  const downloads = [];
  const provider = {
    id: 'example',
    statementImport: { list: async () => listing },
    async downloadDocument(entry) { downloads.push(entry.id); return download ? download(entry) : { data: new Uint8Array([1]), filename: entry.filename }; },
  };
  let current = null;
  const container = document.querySelector('.pf');
  FSD.mountPfPanel({ container, provider, report() {},
    acquire() { if (current) return null; current = FSD.createStopController(); return current; }, release() { current = null; } });
  const click = async (text) => {
    const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent.includes(text));
    assert.ok(button, `no button "${text}"`);
    button.dispatchEvent(new (document.defaultView.Event)('click'));
    await flush();
  };
  return { container, messages, downloads, click, FSD, stop: () => current?.stop(), sent: (action) => messages.filter((message) => message.action === action) };
}

function statement(id, periodEnd, accounts = ['a']) {
  return { document: { id, title: id, filename: `Example/Statements/${id}.pdf`, account: 'Example account' }, periodEnd, accounts };
}

const one = { ref: 'a', label: 'Example account', siteAccount: '2000001', number: null };
const matched = { ref: 'a', status: 'matched', account: { acct_id: 7 } };

test('gets the gaps and newer statements oldest first, and leaves older ones to the owner', async () => {
  const listing = { accounts: [one], documents: [statement('new', '2025-04-30'), statement('gap', '2025-02-28'),
    statement('have', '2025-03-31'), statement('old', '2020-01-31')] };
  const reasons = { '2025-04-30': 'newer', '2025-02-28': 'gap', '2020-01-31': 'older' };
  const { click, downloads, sent, container } = harness({ listing, answers: {
    pfConnect: { connected: true }, pfAccounts: { accounts: [{ id: 7, name: 'Example' }] },
    pfCompare: ({ documents }) => ({ result: { accounts: [matched], documents: documents.map(({ ref, period_end: end }) => ({
      ref, status: reasons[end] ? 'missing' : 'covered', reason: reasons[end] || null, account_ids: [7] })) } }),
    pfImportStatement: { outcome: 'imported' },
  } });
  await click('Get missing statements');
  assert.deepEqual(downloads, ['gap', 'new']);
  assert.equal(sent('pfImportStatement')[0].filename, 'Example/Statements/gap.pdf');
  assert.deepEqual([...sent('pfImportStatement')[0].accountIds], [7]);
  await click('Get 1 more statement');
  assert.deepEqual(downloads, ['gap', 'new', 'old']);
  assert.match(container.querySelector('.pf-summary').textContent, /1 imported/);
});

test('an empty account list explains setup and a retry offers newly added accounts', async () => {
  const accounts = [];
  const { click, downloads, sent, container } = harness({ listing: { accounts: [one], documents: [statement('new', '2025-04-30')] }, answers: {
    pfConnect: { connected: true }, pfAccounts: { accounts },
    pfCompare: { result: { accounts: [{ ref: 'a', status: 'unmatched' }], documents: [{ ref: '0', status: 'unmatched' }] } },
  } });
  await click('Get missing statements');
  assert.match(container.querySelector('.pf-summary').textContent, /add.*account.*in pf/i);
  assert.equal(container.querySelector('.pf-matching select'), null);
  accounts.push({ id: 7, name: 'Example' });
  await click('Get missing statements');
  assert.match(container.querySelector('.pf-matching select').textContent, /Example/);
  assert.equal(sent('pfAccounts').length, 2);
  assert.equal(sent('pfLinkSiteAccount').length, 0);
  assert.deepEqual(downloads, []);
});

test('asks once which account an unknown one is, and downloads nothing before the answer', async () => {
  let known = false;
  const { click, downloads, sent, container } = harness({ listing: { accounts: [one], documents: [statement('new', '2025-04-30')] }, answers: {
    pfConnect: { connected: true }, pfAccounts: { accounts: [{ id: 7, name: 'Example' }] },
    pfLinkSiteAccount: () => { known = true; return {}; },
    pfCompare: ({ documents }) => ({ result: known
      ? { accounts: [matched], documents: [{ ref: documents[0].ref, status: 'missing', reason: 'newer', account_ids: [7] }] }
      : { accounts: [{ ref: 'a', status: 'unmatched', candidates: [{ acct_id: 7 }] }], documents: [{ ref: '0', status: 'unmatched' }] } }),
    pfImportStatement: { outcome: 'imported' },
  } });
  await click('Get missing statements');
  assert.deepEqual(downloads, []);
  assert.equal(container.querySelector('.pf-matching option[selected]').textContent, 'Example');
  await click('Save and continue');
  assert.equal(sent('pfLinkSiteAccount')[0].siteAccount, '2000001');
  assert.equal(sent('pfLinkSiteAccount')[0].accountId, 7);
  assert.deepEqual(downloads, ['new']);
});

test('a site that makes statements on request never offers months from before the history pf has', async () => {
  const { click, downloads, container } = harness({ listing: { onRequest: true, accounts: [one], documents: [statement('old', '2015-01-31')] }, answers: {
    pfConnect: { connected: true },
    pfCompare: { result: { accounts: [matched], documents: [{ ref: '0', status: 'missing', reason: 'older', account_ids: [7] }] } },
  } });
  await click('Get missing statements');
  assert.deepEqual(downloads, []);
  assert.equal(container.querySelector('.pf-older').textContent, '');
});

test('without access to pf it opens settings and touches neither site', async () => {
  let listed = false;
  const listing = { get accounts() { listed = true; return []; }, documents: [] };
  const { click, messages } = harness({ listing, answers: { pfConnect: { needsAccess: true } } });
  await click('Get missing statements');
  assert.deepEqual(messages.map((message) => message.action), ['pfConnect', 'pfOpenSettings']);
  assert.equal(listed, false);
});

test('a lapsed session, a refusal, or three failures in a row stop the run', async () => {
  const documents = ['2025-01-31', '2025-02-28', '2025-03-31', '2025-04-30', '2025-05-31'].map((end) => statement(end, end));
  for (const [error, expected] of [[{ sessionExpired: true }, 1], [{ blocked: true }, 1], [{ status: 429 }, 1], [{}, 3]]) {
    const { click, downloads, container } = harness({ listing: { accounts: [one], documents }, answers: {
      pfConnect: { connected: true }, pfAccounts: { accounts: [] },
      pfCompare: (message) => ({ result: { accounts: [matched], documents: message.documents.map(({ ref }) => ({ ref, status: 'missing', reason: 'newer', account_ids: [7] })) } }),
    }, download() { throw Object.assign(new Error('Example refusal'), error); } });
    await click('Get missing statements');
    assert.equal(downloads.length, expected);
    assert.match(container.querySelector('.pf-summary').textContent, /^Stopped/);
  }
});

test('pf refusing after its retries stops the run before the next statement is fetched', async () => {
  const { click, downloads } = harness({ listing: { accounts: [one], documents: [statement('a', '2025-03-31'), statement('b', '2025-04-30')] }, answers: {
    pfConnect: { connected: true }, pfAccounts: { accounts: [] },
    pfCompare: (message) => ({ result: { accounts: [matched], documents: message.documents.map(({ ref }) => ({ ref, status: 'missing', reason: 'newer', account_ids: [7] })) } }),
    pfImportStatement: { ok: false, error: 'Too many requests', status: 429 },
  } });
  await click('Get missing statements');
  assert.deepEqual(downloads, ['a']);
});

test('a statement that waits shows its warnings and imports when the owner approves it', async () => {
  const item = { id: 's1', title: 'new', ready: false, period: { from: '2025-04-01', to: '2025-04-30' }, totalsAgree: true,
    warnings: [{ severity: 'blocking', message: 'Example warning' }],
    accounts: [{ block: 0, name: 'Example', last4: '0001', opening: 1, closing: 2, added: 1, settled: false, accountId: null, candidates: [7] }] };
  const { click, sent, container } = harness({ listing: { accounts: [one], documents: [statement('new', '2025-04-30')] }, answers: {
    pfConnect: { connected: true }, pfAccounts: { accounts: [{ id: 7, name: 'Example' }] },
    pfCompare: { result: { accounts: [matched], documents: [{ ref: '0', status: 'missing', reason: 'newer', account_ids: [7] }] } },
    pfImportStatement: { outcome: 'waiting', item }, pfApprove: { outcome: 'imported', others: [] },
  } });
  await click('Get missing statements');
  assert.match(container.querySelector('.pf-card').textContent, /Example warning/);
  await click('Save accounts and import');
  assert.equal(sent('pfApprove')[0].choices[0], 7);
  assert.equal(container.querySelector('.pf-card'), null);
  assert.equal(container.querySelector('.pf-review h4'), null);
  assert.equal(container.querySelector('.pf-summary').textContent, 'Nothing left to review.');
  assert.doesNotMatch(container.querySelector('.pf-results').textContent, /Needs your review/);
});

test('reads a same-site address in the page and leaves another host to the background', async () => {
  const { FSD } = harness({ listing: {}, answers: {} });
  const provider = (url) => ({ statementImport: {}, async downloadDocument() { return { url }; } });
  const elsewhere = await FSD.pfSync.fetchStatement(provider('https://reports.example.test/a.pdf'), {});
  assert.equal(elsewhere.url, 'https://reports.example.test/a.pdf');
  await assert.rejects(FSD.pfSync.fetchStatement(provider('https://site.example.test/a.pdf'), {}), /fetch is not a function/);
});

test('reviews put actions first and defer account warnings without changing downloads or losing choices', async () => {
  const ids = ['blocked', 'warned', 'choice', 'ready', 'last'];
  const documents = ids.map((id, i) => statement(id, `2025-01-0${i + 1}`));
  const waiting = (id, ready, accountWarning, settled = true) => ({ outcome: 'waiting', item: {
    id, title: id, ready, period: {}, totalsAgree: true, accountWarning,
    warnings: [{ message: 'Review this statement.' }],
    accounts: [{ block: 0, name: 'Example', settled, candidates: [7] }],
  } });
  const items = {
    blocked: waiting('blocked', false, false),
    warned: waiting('warned', true, true),
    choice: waiting('choice', false, true, false),
    ready: waiting('ready', true, false),
    last: waiting('last', true, false),
  };
  const { click, container, downloads, sent } = harness({ listing: { accounts: [one], documents }, answers: {
    pfConnect: { connected: true }, pfAccounts: { accounts: [{ id: 7, name: 'Example' }] },
    pfCompare: (message) => ({ result: { accounts: [matched], documents: message.documents.map(({ ref }) => ({
      ref, status: 'missing', reason: 'newer', account_ids: [7] })) } }),
    pfImportStatement: ({ title }) => items[title],
    pfApprove: () => ({ ...waiting('choice', true, false), others: [] }),
  } });
  const order = () => [...container.querySelectorAll('.pf-card')].map((card) => card.dataset.id);
  const headings = () => [...container.querySelectorAll('.pf-review h4')].map((heading) => heading.textContent);
  await click('Get missing statements');
  assert.deepEqual(downloads, ids);
  assert.deepEqual(headings(), ['Review now (2)', 'Account warnings (2)', 'Cannot import (1)']);
  assert.deepEqual(order(), ['ready', 'last', 'warned', 'choice', 'blocked']);
  await click('Save accounts and import');
  assert.equal(sent('pfApprove')[0].choices[0], 7);
  assert.deepEqual(order(), ['ready', 'last', 'choice', 'warned', 'blocked']);
  assert.deepEqual(headings(), ['Review now (3)', 'Account warnings (1)', 'Cannot import (1)']);
  assert.match(container.querySelector('.pf-summary').textContent, /5 statements left/);
});

test('refreshing related statements keeps each account label when a card changes groups', async () => {
  const first = statement('first', '2025-01-31');
  const second = statement('second', '2025-02-28');
  first.document.account = 'Example individual';
  second.document.account = 'Example joint';
  const waiting = (id, settled) => ({ outcome: 'waiting', item: {
    id, title: id, ready: settled, period: {}, totalsAgree: true, accountWarning: !settled,
    warnings: [{ message: 'Review this statement.' }],
    accounts: [{ block: 0, name: 'Example', settled, candidates: [7] }],
  } });
  const { click, container } = harness({ listing: { accounts: [one], documents: [first, second] }, answers: {
    pfConnect: { connected: true }, pfAccounts: { accounts: [{ id: 7, name: 'Example' }] },
    pfCompare: (message) => ({ result: { accounts: [matched], documents: message.documents.map(({ ref }) => ({
      ref, status: 'missing', reason: 'newer', account_ids: [7] })) } }),
    pfImportStatement: ({ title }) => waiting(title, false),
    pfApprove: { outcome: 'imported', others: [{ id: 'second', title: 'second', ...waiting('second', true) }] },
  } });
  await click('Get missing statements');
  await click('Save accounts and import');
  assert.equal(container.querySelector('.pf-review h4').textContent, 'Review now (1)');
  assert.equal(container.querySelector('.pf-card h5').textContent, 'Example joint · second');
  assert.equal(container.querySelector('.pf-card button').getAttribute('aria-label'), 'Import anyway — Example joint · second');
});
