'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const files = ['core/runtime.js', 'core/batch.js', 'core/pf-sync.js', 'core/pf-panel.js', 'core/pf-receipts.js'];
const flush = async () => { for (let turn = 0; turn < 400; turn += 1) await new Promise(setImmediate); };

function harness({ ids, held = [], left = 0, answers = {}, fetchReceipt }) {
  const { document } = parseHTML('<html><body><div class="pf"></div></body></html>');
  const messages = [];
  const defaults = {
    pfConnect: { connected: true },
    pfCompareReceipts: ({ orderIds }) => ({ orders: orderIds.map((id) => ({ order_id: id, status: held.includes(id) ? 'held' : id === 'partial' ? 'partial' : 'missing' })) }),
    pfImportReceipts: { duplicates: 0 }, ...answers,
  };
  const browser = { runtime: { async sendMessage(message) {
    messages.push(message);
    const answer = defaults[message.action];
    return { ok: true, ...(typeof answer === 'function' ? await answer(message) : answer) };
  } } };
  const scope = vm.createContext({ document, browser, URL, Uint8Array, TextEncoder, setTimeout: (callback) => setImmediate(callback), clearTimeout, location: { origin: 'https://site.example.test' } });
  for (const file of files) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), scope);
  const FSD = scope.FinancialStatementDownloader;
  const fetched = [];
  const provider = { id: 'example', label: 'Example', receiptImport: {
    delayMs: 0,
    async list() { return { receipts: ids.map((id) => ({ orderId: id, title: `Order ${id}`, entry: id })), left, leftReason: 'not finished yet' }; },
    async fetch(id) { fetched.push(id); return fetchReceipt ? fetchReceipt(id) : { order_id: id, warnings: [] }; },
  } };
  let current = null;
  const container = document.querySelector('.pf');
  FSD.mountPfReceipts({ container, provider, report() {},
    acquire() { if (current) return null; current = FSD.createStopController(); return current; }, release() { current = null; } });
  return { container, fetched, stop: () => current.stop(), sent: (action) => messages.filter((message) => message.action === action),
    summary: () => container.querySelector('.pf-summary').textContent,
    async start() { container.querySelector('button').dispatchEvent(new (document.defaultView.Event)('click')); await flush(); } };
}

test('gets only what pf lacks, sends it in tens, and points to matching', async () => {
  const ids = Array.from({ length: 13 }, (value, index) => `id${index}`);
  const { start, fetched, sent, summary, container } = harness({ ids: [...ids, 'have', 'partial'], held: ['have'], left: 2 });
  await start();
  assert.deepEqual(fetched, [...ids, 'partial']);
  assert.deepEqual(sent('pfImportReceipts').map((message) => message.receipts.length), [10, 4]);
  assert.equal(summary(), '14 sent to pf. 2 left out: not finished yet.');
  assert.equal(container.querySelector('a').href, 'https://pfifi.com/finance/receipts');
});

test('asks about at most 500 receipts at a time', async () => {
  const ids = Array.from({ length: 501 }, (value, index) => `id${index}`);
  const { start, sent, fetched, summary } = harness({ ids, held: ids });
  await start();
  assert.deepEqual(sent('pfCompareReceipts').map((message) => message.orderIds.length), [500, 1]);
  assert.equal(fetched.length, 0);
  assert.equal(summary(), 'pf has all 501 receipts.');
});

test('a refusal stops the run, and what was already read is still sent', async () => {
  const { start, fetched, sent, summary, container } = harness({ ids: ['a', 'b', 'c'], fetchReceipt(id) {
    if (id === 'b') throw Object.assign(new Error('Refused.'), { blocked: true });
    return { order_id: id, warnings: ['Partly read.'] };
  } });
  await start();
  assert.deepEqual(fetched, ['a', 'b']);
  assert.equal(sent('pfImportReceipts')[0].receipts.length, 1);
  assert.match(summary(), /^Stopped\. 1 sent to pf, 1 incomplete, marked for a look in pf, 1 failed\.$/);
  assert.match(container.querySelector('.pf-results').textContent, /Order b: Failed \(Refused\.\)/);
});

test('one unreadable receipt does not end the run', async () => {
  const { start, fetched, summary } = harness({ ids: ['a', 'b', 'c'], fetchReceipt(id) {
    if (id === 'b') throw new Error('Unreadable.');
    return { order_id: id, warnings: [] };
  } });
  await start();
  assert.equal(fetched.length, 3);
  assert.equal(summary(), '2 sent to pf, 1 failed.');
});

test('without access to pf, the settings page opens and the site is not read', async () => {
  const { start, sent, fetched } = harness({ ids: ['a'], answers: { pfConnect: { needsAccess: true } } });
  await start();
  assert.equal(sent('pfOpenSettings').length, 1);
  assert.equal(sent('pfCompareReceipts').length + fetched.length, 0);
});

function background(client = {}) {
  const scope = vm.createContext({ URL, Uint8Array, TextEncoder, FinancialStatementDownloader: {} });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../core/pf-imports.js'), 'utf8'), scope);
  return { ...scope.FinancialStatementDownloader.pfImports, client };
}
const now = (operation) => operation();

test('the background sends each file once and counts what pf already had', async () => {
  const calls = [];
  const { importReceipts } = background();
  const client = {
    async tickets(uploads, purpose) { calls.push(['tickets', uploads.map((file) => file.filename), purpose]); return uploads.map((file, index) => ({ reference: `stg_${index}` })); },
    async put(ticket) { calls.push(['put', ticket.reference]); return ticket.reference; },
    async importReceipts(references) { calls.push(['import', references]); return [{ duplicate: true }, { duplicate: false }]; },
  };
  const receipts = ['1', '2'].map((id) => ({ marketplace: 'goshippo.com', order_id: id }));
  assert.equal((await importReceipts(client, 'goshippo.com', receipts, now)).duplicates, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['tickets', ['goshippo-1.json', 'goshippo-2.json'], 'finance_import'], ['put', 'stg_0'], ['put', 'stg_1'], ['import', ['stg_0', 'stg_1']]]);
});

test('a page can send only its own site’s receipts', async () => {
  const { importReceipts, marketplaceOf } = background();
  await assert.rejects(importReceipts({}, 'doordash.com', [{ marketplace: 'goshippo.com', order_id: '1' }], now), /another site/);
  await assert.rejects(importReceipts({}, 'goshippo.com', [{ marketplace: 'goshippo.com', order_id: '../1' }], now), /another site/);
  await assert.rejects(importReceipts({}, 'goshippo.com', Array(11).fill({ marketplace: 'goshippo.com', order_id: '1' }), now), /between one and ten/);
  const at = (url, extra = {}) => marketplaceOf({ tab: { id: 1 }, frameId: 0, url, ...extra });
  assert.equal(at('https://gcx.app/my_orders?page=2'), 'gcx.app');
  assert.equal(at('https://gcx.app/my_orders/EXAMPLEORDERABC'), null);
  assert.equal(at('https://gcx.app/my_raise_cash'), null);
  assert.equal(at('https://www.doordash.com/orders'), 'doordash.com');
  assert.equal(at('https://apps.goshippo.com/settings/account/billing?tab=1'), 'goshippo.com');
  // The sites change pages without loading a new one, so any of their pages can be the sender's address.
  assert.equal(at('https://www.doordash.com/home'), 'doordash.com');
  assert.equal(at('http://www.doordash.com/orders'), null);
  assert.equal(at('https://www.doordash.com.example.test/orders'), null);
  assert.equal(at('https://www.doordash.com/orders', { frameId: 1 }), null);
});

test('cash pages use the separate staged evidence endpoint, without receipt writes', async () => {
  const { importGcxCash } = background();
  const snapshot = { schema: 'gcx.cash.v1', marketplace: 'gcx.app', balance_cents: 0, activities: [] };
  await assert.rejects(importGcxCash({}, { ...snapshot, marketplace: 'example.test' }), /Expected/);
  const client = {
    async upload(bytes, filename, purpose) {
      assert.equal(purpose, 'finance_import');
      assert.equal(filename, 'gcx-cash.json');
      assert.deepEqual(JSON.parse(new TextDecoder().decode(bytes)), snapshot);
      return 'staged';
    },
    async importCashSnapshot(reference) { assert.equal(reference, 'staged'); return { duplicate: true }; },
  };
  assert.equal((await importGcxCash(client, snapshot)).duplicate, true);
});

test('GCX tickets require a printed order identifier of either supported length throughout the batch', async () => {
  const { importReceipts } = background();
  const receipt = (order_id) => ({ marketplace: 'gcx.app', order_id });
  const files = [];
  const client = {
    async tickets(batch) { files.push(...batch); return []; },
    async importReceipts() { return []; },
  };
  const legacy = receipt('000ABC1234');
  for (const id of [1234567890, ['000ABC1234'], '000ABC1234\n', '000abc1234', '000ABC123456']) {
    await assert.rejects(importReceipts(client, 'gcx.app', [legacy, receipt(id)], now), /another site/);
  }
  assert.equal(files.length, 0);
  await importReceipts(client, 'gcx.app', [legacy, receipt('EXAMPLEORDERABC')], now);
  assert.equal(files[0].filename, 'gcx-000ABC1234.json');
  assert.equal(files.length, 2);
});
