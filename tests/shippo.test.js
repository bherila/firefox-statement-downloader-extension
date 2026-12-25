'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ID = '0'.repeat(31);
const PAGE = 'https://apps.goshippo.com/settings/account/billing';
const plain = (value) => JSON.parse(JSON.stringify(value));
const invoice = (number, overrides = {}) => ({ object_id: `${ID}${number}`, number, total_amount: 12.35, total_currency: 'USD', status: 'PAID', tax: 0,
  total_adjustment_amount: 0, credit_applied_total: 0, invoice_display_date: '2025-04-02 00:00:00.000000+00:00', ...overrides });
const label = (amount, overrides = {}) => ({ amount, provider_name: 'USPS', servicelevel_name: 'Ground Advantage', tracking_number: 'EXAMPLE-TRACKING', description: 'x', invoice_item_type: 'LABEL_PAYMENT', ...overrides });

function harness(answers) {
  const asked = [];
  const browser = { runtime: { async sendMessage({ action, path: requested }) {
    assert.equal(action, 'shippoGet');
    asked.push(requested);
    const answer = answers(requested);
    return typeof answer?.status === 'number' ? { ok: false, error: 'refused', status: answer.status } : { ok: true, body: answer };
  } } };
  const scope = vm.createContext({ URL, TextEncoder, Date, setTimeout, clearTimeout, browser, document: {}, location: { origin: 'https://apps.goshippo.com', pathname: '/settings/account/billing' } });
  for (const file of ['core/runtime.js', 'core/batch.js', 'core/pf-receipts.js', 'providers/shippo.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), scope);
  }
  const FSD = scope.FinancialStatementDownloader;
  const waits = [];
  FSD.sleep = async (ms) => { waits.push(ms); };
  return { provider: FSD.providers.shippo, asked, waits };
}
const listOf = (results, extra = {}) => ({ count: results.length, next: null, results, ...extra });

test('an invoice becomes a receipt with one line per label, and the cardholder is left out', async () => {
  const { provider, asked, waits } = harness((requested) => {
    if (requested.includes('/items')) return listOf([label(7.1), label(5.25)]);
    if (requested.includes('/adjustments')) return listOf([]);
    return invoice(1, { payment_details: [{ amount: 12.35, last_four: '0001', name: 'EXAMPLE PERSON' }] });
  });
  const result = plain(await provider.receiptImport.fetch(invoice(1), () => {}, null));
  assert.deepEqual(result, {
    schema: 'shippo.invoice.v1', marketplace: 'goshippo.com', currency: 'USD', order_id: '1', source_url: PAGE, store_name: null,
    order_date_text: '2025-04-02', status_text: 'PAID', delivery_date_text: null,
    items: [710, 525].map((amount) => ({ title: 'USPS Ground Advantage label', detail: 'Tracking EXAMPLE-TRACKING', quantity: 1, quantity_unit: 'each', unit_price_cents: amount, line_total_cents: amount })),
    charges: [{ label: 'Shipping labels', amount_cents: 1235 }], payments: [{ method: 'Card', last4: '0001', amount_cents: 1235 }], total_cents: 1235, warnings: [],
  });
  assert.equal(asked.length, 3);
  // Every request after the first waits its turn, including the ones for a single invoice.
  assert.equal(waits.length, 2);
  assert.ok(waits.every((ms) => ms > 900 && ms <= 1950), String(waits));
});

test('credits, adjustments and tax are separate charges that add up to the total', () => {
  const { provider } = harness(() => ({}));
  const result = provider.helpers.toReceipt(invoice(1, { total_amount: 9.35, credit_applied_total: -4, total_adjustment_amount: 0.5, tax: 0.5 }), [label(12.35)], [{ amount: 0.5, description: 'Weight adjustment' }]);
  assert.deepEqual(plain(result.charges.map(({ label: name, amount_cents: cents }) => [name, cents])), [['Shipping labels', 1235], ['Adjustments', 50], ['Credit applied', -400], ['Tax', 50]]);
  assert.equal(result.warnings.length, 0);
  assert.equal(result.items.length, 2);
  const wrong = provider.helpers.toReceipt(invoice(1), [label(1)], []);
  assert.deepEqual(plain(wrong.warnings), ['charges_total_mismatch']);
  assert.throws(() => provider.helpers.toReceipt(invoice(1, { total_currency: 'CAD' }), [], []), /US dollar/);
});

const otherItem = (amount) => label(amount, { invoice_item_type: 'OTHER' });

test('a credit included in the item list stays visible but reduces the invoice only once', () => {
  const { provider } = harness(() => ({}));
  const bill = invoice(1, { charge_total: 40, credit_applied_total: -5.5, total_amount: 34.5, tax: null, total_adjustment_amount: null });
  const result = plain(provider.helpers.toReceipt(bill, [label(40), otherItem(-5.5)], []));
  assert.deepEqual(result.charges, [{ label: 'Shipping labels', amount_cents: 4000 }, { label: 'Credit applied', amount_cents: -550 }]);
  assert.deepEqual(result.items.map((item) => item.line_total_cents), [4000, -550]);
  assert.deepEqual(result.warnings, []);
});

test('split item credits preserve positive fees, separate adjustments and tax', () => {
  const { provider } = harness(() => ({}));
  const bill = invoice(1, { charge_total: '42.00', credit_applied_total: '-5.50', total_amount: 37.25, tax: 1, total_adjustment_amount: -0.25 });
  const result = plain(provider.helpers.toReceipt(bill, [label(40), otherItem(2), otherItem(-3.12), otherItem(-2.38)], [{ amount: -0.25 }]));
  assert.deepEqual(result.charges.map((charge) => charge.amount_cents), [4000, 200, -25, -550, 100]);
  assert.deepEqual(result.warnings, []);
});

test('an equal discount and invoice credit remain distinct when the subtotal includes the discount', () => {
  const { provider } = harness(() => ({}));
  const bill = invoice(1, { charge_total: 34.5, credit_applied_total: -5.5, total_amount: 29 });
  const result = plain(provider.helpers.toReceipt(bill, [label(40), otherItem(-5.5)], []));
  assert.deepEqual(result.charges.map((charge) => charge.amount_cents), [4000, -550, -550]);
  assert.deepEqual(result.warnings, []);
});

test('ambiguous items and missing or conflicting invoice totals retain the mismatch warning', () => {
  const { provider } = harness(() => ({}));
  const bill = invoice(1, { charge_total: 40, credit_applied_total: -5.5, total_amount: 34.5 });
  for (const [overrides, lines] of [
    [{ charge_total: null }, [label(40), otherItem(-5.5)]],
    [{ charge_total: 39 }, [label(40), otherItem(-5.5)]],
    [{ total_amount: 34 }, [label(40), otherItem(-5.5)]],
    [{ tax: 'invalid' }, [label(40), otherItem(-5.5)]],
    [{}, [label(40), otherItem(-5.5), otherItem(null)]],
    [{}, [label(40), label(-5.5)]],
    [{}, [label(41), otherItem(-6.5)]],
  ]) {
    const result = provider.helpers.toReceipt({ ...bill, ...overrides }, lines, []);
    assert.ok(result.warnings.includes('charges_total_mismatch'));
  }
});

test('every page of invoices is read, and one Shippo has not charged yet is left out', async () => {
  const { provider } = harness((requested) => (requested.includes('page=1')
    ? { count: 3, next: 'more', results: [invoice(3, { status: 'OPEN' }), invoice(2)] } : { count: 3, next: null, results: [invoice(1)] }));
  const listing = await provider.receiptImport.list(() => {}, null);
  assert.deepEqual(plain(listing.receipts.map((entry) => entry.orderId)), ['2', '1']);
  assert.equal(listing.left, 1);
});

test('a list that stops short of its own count, or an unreadable invoice, is an error', async () => {
  await assert.rejects(harness(() => ({ count: 9, next: null, results: [invoice(1)] })).provider.receiptImport.list(() => {}, null), /1 of 9/);
  await assert.rejects(harness(() => listOf([invoice(1, { invoice_display_date: null })])).provider.receiptImport.list(() => {}, null), /can’t read/);
  await assert.rejects(harness(() => ({ status: 429 })).provider.receiptImport.list(() => {}, null), (error) => error.blocked === true);
});

function session(respond = () => ({ ok: true, status: 200, async json() { return { results: [] }; } })) {
  const listeners = {};
  const requests = [];
  const browser = {
    webRequest: { onBeforeSendHeaders: { addListener(callback, filter) { listeners.headers = callback; listeners.filter = filter; } } },
    tabs: { onRemoved: { addListener(callback) { listeners.removed = callback; } } },
    runtime: { onMessage: { addListener(callback) { listeners.message = callback; } } },
  };
  const scope = vm.createContext({ browser, fetch: async (url, init) => { requests.push({ url, ...init }); return respond(); } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../core/shippo-session.js'), 'utf8'), scope);
  const observe = (extra = {}) => listeners.headers({ tabId: 4, originUrl: PAGE, requestHeaders: [{ name: 'Authorization', value: 'JWT synthetic' }], ...extra });
  const get = (requested = '/v1/invoices/?page=1&results=25', sender = {}) => listeners.message({ action: 'shippoGet', path: requested }, { tab: { id: 4 }, frameId: 0, url: PAGE, ...sender });
  return { listeners, requests, observe, get };
}

test('the token stays in the background, belongs to one tab, and goes only to Shippo', async () => {
  const { observe, get, requests, listeners } = session();
  assert.match((await get()).error, /Reload/);
  assert.equal(observe(), undefined);
  const answer = await get();
  assert.equal(answer.ok, true);
  assert.ok(!JSON.stringify(answer).includes('synthetic'));
  assert.equal(requests[0].url, 'https://service.goshippo.com/v1/invoices/?page=1&results=25');
  assert.equal(requests[0].headers.Authorization, 'JWT synthetic');
  assert.equal(requests[0].credentials, 'omit');
  assert.match((await get(undefined, { tab: { id: 5 } })).error, /Reload/);
  listeners.removed(4);
  assert.match((await get()).error, /Reload/);
});

test('ignores tokens from other origins and private windows, and answers only Shippo’s own pages', async () => {
  const { observe, get, requests } = session();
  for (const extra of [{ originUrl: 'https://example.test/' }, { originUrl: 'https://apps.goshippo.com.example.test/' }, { incognito: true }, { tabId: -1 }]) observe(extra);
  assert.match((await get()).error, /Reload/);
  observe();
  for (const sender of [{ url: 'https://example.test/' }, { url: 'https://apps.goshippo.com.example.test/' }, { frameId: 2 }, { tab: { id: 4, incognito: true } }, { tab: undefined }]) assert.equal(get(undefined, sender), undefined);
  assert.equal(requests.length, 0);
});

test('only invoice reads are allowed, and a lapsed token is forgotten', async () => {
  const { observe, get, requests } = session(() => ({ ok: false, status: 401 }));
  observe();
  for (const requested of ['/v1/addresses/', '/v1/invoices/../addresses', `/v1/invoices/${ID}1/pay`, '//example.test/v1/invoices/?page=1&results=25', '/v1/invoices/?page=1&results=25&x=1']) {
    assert.match((await get(requested)).error, /not allowed/);
  }
  assert.equal(requests.length, 0);
  assert.equal((await get()).status, 401);
  assert.match((await get()).error, /Reload/);
});

test('invoice reads use the billing page defaults and paginate each collection independently', async () => {
  const base = `/v1/invoices/${ID}1`;
  const { asked, provider } = harness((path) => {
    if (path === base) return invoice(1);
    const lines = path.includes('/items');
    const second = path.includes('page=2');
    return listOf(lines ? [label(second ? 5.25 : 7.1)] : [], { count: lines ? 2 : 0, next: second ? null : 'more' });
  });
  const result = await provider.receiptImport.fetch(invoice(1), () => {}, null);
  assert.equal(result.items.length, 2);
  assert.deepEqual(asked, [base, base + '/items?results=200', base + '/items?page=2&results=200', base + '/adjustments', base + '/adjustments?page=2']);
  const { observe, get } = session();
  observe();
  for (const path of asked) assert.equal((await get(path)).ok, true);
  for (const suffix of ['/adjustments?results=200', '/items?results=200&extra=1', '/adjustments?page=2&results=200']) {
    assert.match((await get(base + suffix)).error, /not allowed/);
  }
});

test('bad requests stop the batch and identify which invoice read failed', async () => {
  const { provider, asked } = harness((path) => path.includes('/items') ? { status: 400 } : invoice(1));
  await assert.rejects(provider.receiptImport.fetch(invoice(1), () => {}, null),
    (error) => error.blocked && error.status === 400 && /items/.test(error.message));
  assert.equal(asked.length, 2);
});

test('only adjustment reads use the newer billing API version on every page', async () => {
  const { observe, get, requests } = session();
  observe();
  const base = `/v1/invoices/${ID}1`;
  for (const [path, version] of [
    ['/v1/invoices/?page=1&results=25', '2014-02-11'],
    [base, '2014-02-11'],
    [base + '/items?results=200', '2014-02-11'],
    [base + '/adjustments', '2018-02-08'],
    [base + '/adjustments?page=2', '2018-02-08'],
    [base + '/items?page=2&results=200', '2014-02-11'],
  ]) {
    assert.equal((await get(path)).ok, true);
    assert.equal(requests.at(-1).headers['Shippo-API-Version'], version, path);
  }
});
