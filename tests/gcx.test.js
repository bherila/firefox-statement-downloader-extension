'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const PAGE = 'https://gcx.app/my_orders';
const ID = 'EXAMPLEORDERABC';
const card = `<h3 class="orderDetails__heading">DoorDash</h3><div class="cardDetails">
<div class="cardDetails__savings">
<div class="cardDetails__row">Card Value:<div class="right">$25.00</div></div>
<div class="cardDetails__row">You Saved:<div class="right">$2.50</div></div>
<div class="cardDetails__row cardDetails__current">Balance as of<br>02/05/2026:<div class="right">$0.00</div></div></div>
<span class="line-item-account-number">XXXXXXXXXXXXA123</span><span>PRIVATE PIN</span>
<a href="/private">Reveal</a></div>`;
const order = (id = ID) => `<article class="singleOrder"><section class="orderSummary">
<div class="orderSummary__row"><div class="orderSummary__feature">ORDER DATE:</div><div class="orderSummary__value">01/05/26</div></div>
<div class="orderSummary__row"><div class="orderSummary__feature">ORDER NUMBER:</div><div class="orderSummary__value">${id}</div></div>
<div class="orderSummary__countTotal"><div class="orderSummary__value"><strong>1</strong></div><div class="orderSummary__value"><strong>$23.00</strong></div></div>
<div class="orderSummary__number"><a href="/my_orders/${id}">View Order Details</a></div></section>
<section class="delivered">Delivered Digitally</section><section class="orderDetails"><script>PRIVATE</script>${card}</section></article>`;

function harness(...pages) {
  const asked = [];
  const { document } = parseHTML('<html><body></body></html>');
  const scope = vm.createContext({ document, location: new URL(PAGE), TextEncoder, setTimeout, clearTimeout,
    async fetch(url, options) {
      assert.equal(options.redirect, 'error');
      assert.equal(options.mode, 'same-origin');
      asked.push(url);
      const page = pages.shift();
      return { ok: typeof page === 'string', status: page, text: async () => page };
    } });
  for (const file of ['core/runtime.js', 'core/batch.js', 'core/pf-receipts.js', 'providers/gcx.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), scope);
  }
  scope.FinancialStatementDownloader.sleep = async () => {};
  const provider = scope.FinancialStatementDownloader.providers.gcx;
  const list = () => provider.receiptImport.list(() => {});
  return { scope, document, asked, provider, list };
}

test('only delivered orders, at face value distinct from cost, dated balance and fees, with no credentials or links', async () => {
  const { list, asked, provider, scope } = harness(order() + '<a href="/my_orders?page=2">Next</a>', order().replace('Delivered Digitally', 'Pending'));
  assert.equal(provider.isSupportedPage(), true);
  scope.location = new URL(`${PAGE}/${ID}`);
  assert.equal(provider.isSupportedPage(), false);
  const { receipts, left } = await list();
  assert.equal(left, 1);
  assert.deepEqual(asked, [PAGE, PAGE + '?page=2']);
  const receipt = await provider.receiptImport.fetch(receipts[0].entry);
  assert.equal(receipt.source_url, PAGE);
  assert.equal(receipt.order_date_text, '2026-01-05');
  assert.equal(receipt.total_cents, 2300);
  assert.equal(receipt.charges[1].amount_cents, 50);
  assert.deepEqual(JSON.parse(JSON.stringify(receipt.items)), [{ title: 'DoorDash gift card', detail: null, quantity: 1, quantity_unit: 'each',
    unit_price_cents: 2250, line_total_cents: 2250, face_value_cents: 2500, balance_cents: 0, balance_date: '2026-02-05', ending_in: 'A123' }]);
  assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE|XXXX|private/);
});

test('a counted digital delivery must cover every card in the order', async () => {
  const counted = (n) => order().replace('Delivered Digitally', `<strong>${n}</strong> Item(s)\n<strong>Delivered Digitally</strong>`);
  const pair = counted(2).replace('<strong>1</strong>', '<strong>2</strong>').replace(card, card + card);
  for (const [source, expected] of [[counted(1), 1], [pair, 2]]) {
    const result = await harness(source).list();
    assert.equal(result.left, 0);
    assert.equal(result.receipts[0].entry.items.length, expected);
  }
  await assert.rejects(harness(counted(2)).list(), /incomplete/);
  await assert.rejects(harness(pair.replace('2</strong> Item(s)', '1</strong> Item(s)')).list(), /incomplete/);
  for (const status of ['Not Delivered Digitally', 'Pending', 'Delivered Digitally (partial)']) {
    const result = await harness(counted(1).replace('Delivered Digitally', status)).list();
    assert.equal(result.receipts.length, 0);
    assert.equal(result.left, 1);
  }
});

test('links require opt-in and an unmasked number never supplies even a suffix', async () => {
  const { provider, document, list } = harness(order().replace('XXXXXXXXXXXXA123', 'EXAMPLEUNMASKED'));
  provider.renderControls(document.body);
  document.querySelector('input').checked = true;
  const receipt = (await list()).receipts[0].entry;
  assert.equal(receipt.source_url, PAGE + '/' + ID);
  assert.equal(receipt.items[0].ending_in, null);
  assert.doesNotMatch(JSON.stringify(receipt), /UNMASKED/);
});

test('refusal, incomplete orders, bad dates, unexpected links or duplicate pages stop the scan', async () => {
  for (const source of [403, order().replace('<strong>1', '<strong>2'), order().replace('01/05/26', '02/30/26'),
    order().replace('/my_orders/', '/other/'), order() + order(), 'Please sign in']) {
    const { list, asked } = harness(source);
    await assert.rejects(list(), /GCX/);
    assert.deepEqual(asked, [PAGE]);
  }
});

test('GCX Cash is visible-page evidence only and descriptions never leave the browser', () => {
  const { scope, document } = harness();
  const { cashSnapshot } = scope.FinancialStatementDownloader.providers.gcxCash.helpers;
  document.body.innerHTML = '<a href="/my_raise_cash">$0.00</a><table><tr><td>DATE</td><td>ORDER NUMBER</td><td>DESCRIPTION</td><td>EXPIRATION DATE</td><td>GCX CASH</td></tr></table>';
  assert.equal(cashSnapshot(document).activities.length, 0);
  const table = document.querySelector('table');
  table.innerHTML += '<tr><td>01/05/26</td><td>EXAMPLEORDERABC</td><td>Redeemed PRIVATE</td><td>—</td><td>-$2.50</td></tr>';
  table.innerHTML += '<tr><td>01/04/26</td><td>000ABC1234</td><td>Earned</td><td>—</td><td>$1.00</td></tr>';
  const snapshot = cashSnapshot(document);
  assert.equal(snapshot.activities[1].order_ids[0], '000ABC1234');
  assert.equal(snapshot.balance_cents, 0);
  assert.equal(snapshot.activities[0].amount_cents, -250);
  assert.equal(snapshot.activities[0].activity_type, 'redemption');
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE/);
  table.innerHTML += '<tr><td>unknown</td></tr>';
  assert.throws(() => cashSnapshot(document), /Could not read/);
});

test('legacy orders preserve leading zeros, exact links and checkout credits without discounting rewards', async () => {
  const id = '000ABC1234';
  const source = order(id).replace('You Saved:', 'You Earned:');
  const { list, provider, document } = harness(source + order());
  provider.renderControls(document.body);
  document.querySelector('input').checked = true;
  const { receipts } = await list();
  assert.equal(receipts.length, 2);
  const legacy = receipts[0].entry;
  assert.equal(legacy.order_id, id);
  assert.equal(legacy.source_url, PAGE + '/' + id);
  assert.equal(legacy.items[0].line_total_cents, 2500);
  assert.equal(legacy.charges[1].amount_cents, -200);
  assert.equal(legacy.total_cents, 2300);
  assert.equal((await harness(order(id)).list()).receipts[0].entry.source_url, PAGE);
  for (const bad of [order(id).replace('/my_orders/' + id, '/my_orders/' + ID),
    source.replace('You Earned:', 'Unknown:'), source.replace('$2.50', 'invalid'),
    source.replace('You Earned:', 'You Saved:<div class="right">invalid</div></div><div class="cardDetails__row">You Earned:'),
    ...[9, 11, 12, 13, 14, 16].map((n) => order('A'.repeat(n)))]) {
    await assert.rejects(harness(bad).list(), /GCX/);
  }
});

test('a reward alongside a discount never reduces the price a second time', async () => {
  const reward = '<div class="cardDetails__row">You Earned:<div class="right">$1.00</div></div>';
  const discount = '<div class="cardDetails__row">You Saved:<div class="right">$2.50</div></div>';
  for (const rows of [reward + discount, discount + reward]) {
    const { receipts } = await harness(order('000ABC1234').replace(discount, rows)).list();
    const receipt = receipts[0].entry;
    assert.equal(receipt.items[0].line_total_cents, 2250);
    assert.equal(receipt.charges[1].amount_cents, 50);
    assert.equal(receipt.total_cents, 2300);
  }
  for (const repeated of [reward, discount]) {
    await assert.rejects(harness(order().replace(discount, repeated + repeated)).list(), /GCX/);
  }
});
