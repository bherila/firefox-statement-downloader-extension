'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const UUID = '00000000-0000-4000-8000-000000000001';
const plain = (value) => JSON.parse(JSON.stringify(value));

function harness(respond = () => ({}), answer = () => ({})) {
  const requests = [];
  const messages = [];
  const browser = { runtime: { async sendMessage(message) { messages.push(message); return { ok: true, ...answer(message) }; } } };
  const scope = vm.createContext({ URL, TextEncoder, Intl, Date, setTimeout, clearTimeout, browser,
    location: { origin: 'https://www.doordash.com', pathname: '/orders', href: 'https://www.doordash.com/orders' }, document: { cookie: 'other=1; csrf_token=synthetic-token' },
    async fetch(url, init) {
      requests.push({ url, ...init });
      return { ok: true, status: 200, url, ...await respond(url, init, requests.length) };
    } });
  for (const file of ['core/runtime.js', 'core/batch.js', 'core/pf-receipts.js', 'providers/doordash.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), scope);
  }
  const FSD = scope.FinancialStatementDownloader;
  FSD.sleep = async () => {};
  return { FSD, provider: FSD.providers.doordash, requests, scope, messages };
}

const order = (overrides = {}) => ({ orderUuid: UUID, submittedAt: '2025-03-02T03:30:00Z', createdAt: '2025-03-02T03:30:00Z',
  fulfilledAt: '2025-03-02T04:00:00Z', cancelledAt: null, store: { name: 'Example Diner' }, ...overrides });
const line = (chargeId, label, cents, sign = '') => ({ chargeId, label, finalMoney: { unitAmount: cents, displayString: `${sign}$$${(cents / 100).toFixed(2)}` } });
const receipt = (overrides = {}) => ({
  storeName: 'Example Diner',
  lineItems: [line('SUBTOTAL', 'Subtotal', 2500), line('TAX', 'Tax', 200), line('CREDITS', 'DoorDash Credits', 1200, '-'), line('TOTAL', 'Total', 1500)],
  orders: [{ creator: { localizedNames: { formalName: 'EXAMPLE PERSON' } }, orderItemsList: [
    { quantity: 2, weightedActualQuantity: null, item: { name: 'Soup "of" the {day}', price: 1000, description: 'private' }, unitPriceMonetaryFields: { unitAmount: 1250 },
      optionsList: [{ itemExtraOption: { name: 'Large' } }, { itemExtraOption: { name: '$undefined' } }] }] }],
  paymentChargeDetailsList: [{ dataList: [{ netAmount: { unitAmount: 1500 }, status: 'succeeded',
    paymentMethod: { brand: 'Visa', last4: '0001', wallet: { type: 'APPLE_PAY' } } }] }],
  ...overrides,
});
const page = (value = receipt(), timezone = 'US/Pacific') => `1:["$","div",null,{"address":{"timezone":"America/New_York"}}]\n2:{"merchantDetails":{"timezone":"${timezone}"},"getConsumerOrderReceipt":${JSON.stringify(value)},"after":"}"}`;

test('an order page becomes the receipt pf stores, without who ordered or where it went', () => {
  const { provider } = harness();
  const result = plain(provider.helpers.toReceipt(order(), page()));
  assert.deepEqual(result, {
    schema: 'doordash.receipt.v1', marketplace: 'doordash.com', currency: 'USD', order_id: UUID.replaceAll('-', ''),
    source_url: `https://www.doordash.com/orders/${UUID}`, store_name: 'Example Diner', order_date_text: '2025-03-01',
    status_text: 'Completed', delivery_date_text: null,
    items: [{ title: 'Soup "of" the {day}', detail: 'Large', quantity: 2, quantity_unit: null, unit_price_cents: 1250, line_total_cents: 2500 }],
    charges: [{ label: 'Subtotal', amount_cents: 2500 }, { label: 'Tax', amount_cents: 200 }, { label: 'DoorDash Credits', amount_cents: -1200 }],
    payments: [{ method: 'Visa (Apple Pay)', last4: '0001', amount_cents: 1500 }], total_cents: 1500, warnings: [],
  });
  assert.ok(!/EXAMPLE PERSON|private/.test(JSON.stringify(result)));
});

test('the order date is the day at the store, not in UTC or at the saved addresses', () => {
  const { provider } = harness();
  assert.equal(provider.helpers.toReceipt(order({ submittedAt: '2025-03-02T06:30:00Z' }), page(receipt(), 'US/Eastern')).order_date_text, '2025-03-02');
  assert.equal(provider.helpers.toReceipt(order({ submittedAt: '2025-03-02T06:30:00Z' }), page(receipt(), 'US/Pacific')).order_date_text, '2025-03-01');
});

test('a receipt that does not add up, or has no total, is marked instead of passed as complete', () => {
  const { provider } = harness();
  const wrong = provider.helpers.toReceipt(order(), page(receipt({ lineItems: [line('SUBTOTAL', 'Subtotal', 2500), line('TOTAL', 'Total', 2400)] })));
  assert.deepEqual(plain(wrong.warnings), ['charges_total_mismatch']);
  const missing = provider.helpers.toReceipt(order(), page(receipt({ lineItems: [line('SUBTOTAL', 'Subtotal', 2500)] })));
  assert.equal(missing.total_cents, null);
  assert.deepEqual(plain(missing.warnings), ['order_total_missing']);
});

test('items sold by weight have no invented line total', () => {
  const { provider } = harness();
  const value = receipt();
  value.orders[0].orderItemsList[0].weightedActualQuantity = 1.5;
  assert.equal(provider.helpers.toReceipt(order(), page(value)).items[0].line_total_cents, null);
});

test('a cancelled order says so in the word pf looks for', () => {
  const { provider } = harness();
  assert.equal(provider.helpers.toReceipt(order({ cancelledAt: '2025-03-02T03:40:00Z', fulfilledAt: null }), page()).status_text, 'Cancelled');
});

test('lists every page until nothing new comes back, and leaves unfinished orders out', async () => {
  const id = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
  const { provider, requests } = harness((url, init) => {
    const { offset } = JSON.parse(init.body).variables;
    // The second page is short, and the site may still have more after it.
    const count = { 0: 20, 20: 3, 40: 2 }[offset] || 0;
    const rows = Array.from({ length: count }, (value, index) => order({ orderUuid: id(offset + index), ...(offset + index === 0 ? { fulfilledAt: null } : {}) }));
    return { async json() { return { data: { getConsumerOrdersWithDetails: rows } }; } };
  });
  const listing = await provider.receiptImport.list(() => {}, null);
  assert.equal(listing.receipts.length, 24);
  assert.equal(listing.left, 1);
  assert.match(listing.receipts[0].orderId, /^[a-f0-9]{32}$/);
  assert.equal(requests.length, 4);
  assert.equal(requests[0].headers['x-csrftoken'], 'synthetic-token');
  assert.ok(!/address|creator|phone/i.test(requests[0].body));
});

test('a refusal is reported as one, and a sign-in page is not read as an order', async () => {
  const refused = harness(() => ({ ok: false, status: 403 }));
  await assert.rejects(refused.provider.receiptImport.fetch(order(), () => {}, null), (error) => error.blocked === true);
  const redirected = harness(() => ({ url: 'https://www.doordash.com/consumer/login', async text() { return ''; } }));
  await assert.rejects(redirected.provider.receiptImport.fetch(order(), () => {}, null), (error) => error.sessionExpired === true);
  const empty = harness(() => ({ async text() { return '{}'; } }));
  await assert.rejects(empty.provider.receiptImport.fetch(order(), () => {}, null), /no receipt/);
});

test('works only on the orders pages, and file names have no path characters', async () => {
  const { provider, scope } = harness((url, init, call) => ({ async json() {
    return { data: { getConsumerOrdersWithDetails: call === 1 ? [order({ store: { name: '../A/B: "C"' } })] : [] } }; } }));
  assert.equal(provider.isSupportedPage(), true);
  scope.location.pathname = '/store/orders';
  assert.equal(provider.isSupportedPage(), false);
  const [document] = await provider.discoverDocuments({}, () => {}, null);
  assert.match(document.filename, /^DoorDash\/2025\/[^/\\:"]+ 00000000\.json$/);
});

const orderPage = (status = 'order_completed', uuid = UUID) => `3:{"getConsumerOrdersPostCheckout":[{"orderUuid":"${uuid}","submittedAt":"2025-03-02T03:30:00Z"}],"orderDetails":{"orderUuid":"${uuid}","orderStatus":"${status}"}}\n${page()}`;
const opened = (text = orderPage(), answer = ({ action }) => (action === 'doordashCapturePolicy' ? { enabled: true, saved: false } : {})) => {
  const view = harness(() => ({ async text() { return text; } }), answer);
  view.scope.location.href = `https://www.doordash.com/orders/${UUID}`;
  view.actions = () => view.messages.map(({ action }) => action);
  return view;
};

test('an opened order is read once and saved, and is the same receipt the list would give', async () => {
  const view = opened();
  await view.provider.observePage();
  await view.provider.observePage();
  assert.equal(view.requests.length, 1);
  assert.deepEqual(view.actions(), ['doordashCapturePolicy', 'captureDoorDashReceipt']);
  assert.deepEqual(plain(view.messages[1].receipt), plain(view.provider.helpers.toReceipt(order(), page())));
  assert.equal(view.provider.passive(), true);
  // Going back to the list and opening it again is a new visit.
  view.scope.location.href = 'https://www.doordash.com/orders';
  await view.provider.observePage();
  assert.equal(view.provider.passive(), false);
  view.scope.location.href = `https://www.doordash.com/orders/${UUID}`;
  await view.provider.observePage();
  assert.equal(view.requests.length, 2);
});

test('nothing is requested for an order already saved, in a private window, or on another page', async () => {
  const saved = opened(orderPage(), () => ({ enabled: true, saved: true }));
  await saved.provider.observePage();
  const off = opened(orderPage(), () => ({ enabled: false }));
  await off.provider.observePage();
  const incognito = opened();
  incognito.scope.browser.extension = { inIncognitoContext: true };
  await incognito.provider.observePage();
  const list = opened();
  list.scope.location.href = 'https://www.doordash.com/orders';
  await list.provider.observePage();
  for (const view of [saved, off, incognito, list]) assert.equal(view.requests.length, 0);
});

test('an order on its way is left alone, and a cancelled one is saved as cancelled', async () => {
  const active = opened(orderPage('order_in_progress'));
  await active.provider.observePage();
  assert.deepEqual(active.actions(), ['doordashCapturePolicy']);
  const cancelled = opened(orderPage('order_cancelled'));
  await cancelled.provider.observePage();
  assert.equal(cancelled.messages[1].receipt.status_text, 'Cancelled');
});

test('an unreadable order, or one that is not the open one, is reported once and not asked for again', async () => {
  for (const text of ['{}', orderPage('order_completed', UUID.replace(/1$/, '2'))]) {
    const view = opened(text);
    await view.provider.observePage();
    await view.provider.observePage();
    assert.deepEqual(view.actions(), ['doordashCapturePolicy', 'doordashPageStatus']);
    assert.equal(view.requests.length, 1);
  }
});

test('leaving the order before it is read saves nothing', async () => {
  const view = opened();
  const { fetch } = view.scope;
  view.scope.fetch = async (...input) => { view.scope.location.href = 'https://www.doordash.com/orders'; return fetch(...input); };
  await view.provider.observePage();
  assert.deepEqual(view.actions(), ['doordashCapturePolicy']);
});
