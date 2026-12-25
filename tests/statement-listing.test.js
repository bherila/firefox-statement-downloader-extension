'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const NOW = Date.parse('2025-05-10T12:00:00Z');
class FixedDate extends Date {
  constructor(...input) { super(...(input.length ? input : [NOW])); }
  static now() { return NOW; }
}

function load(id, extra = {}) {
  const scope = vm.createContext({ URL, URLSearchParams, Uint8Array, TextEncoder, TextDecoder, setTimeout, clearTimeout, Date: FixedDate, ...extra });
  for (const file of ['core/runtime.js', 'core/batch.js', 'core/storage.js', `providers/${id}.js`]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), scope);
  }
  return scope.FinancialStatementDownloader.providers[id];
}

const json = (payload) => ({ ok: true, status: 200, async json() { return payload; } });
const plain = (value) => JSON.parse(JSON.stringify(value));
const day = (iso) => Date.parse(`${iso}T00:00:00Z`) / 1000;

test('Fidelity: numbers accounts in full, closed ones too, and gives a combined statement every open account', async () => {
  const requests = [];
  const provider = load('fidelity', { async fetch(url, init) {
    requests.push(url);
    if (url.includes('customer-am-acctnxt')) {
      return json({ accounts: [{ acctNum: '100000001', preferenceDetail: { name: 'Example' } }, { acctNum: '100000002' }] });
    }
    assert.equal(JSON.parse(init.body).docType, 'STMT');
    return json({ statement: { docDetails: { docDetail: [
      { id: 'one', type: 'Statement', acctNum: '100000001', periodEndDate: day('2025-04-30') },
      { id: 'closed', type: 'Statement', acctNum: '100000009', periodEndDate: day('2019-04-30') },
      { id: 'all', type: 'Statement', isHouseholded: true, periodEndDate: day('2025-03-31') },
      { id: 'letter', type: 'Letter', periodEndDate: day('2025-03-31') },
    ] } } });
  } });
  const { accounts, documents, onRequest } = plain(await provider.statementImport.list());
  assert.equal(onRequest, undefined);
  assert.equal(requests.length, 2);
  assert.deepEqual(accounts.map((account) => account.number), ['100000001', '100000002', '100000009']);
  assert.deepEqual(documents.map((entry) => [entry.document.id, entry.periodEnd, entry.accounts]), [
    ['one', '2025-04-30', ['100000001']], ['closed', '2019-04-30', ['100000009']], ['all', '2025-03-31', ['100000001', '100000002']],
  ]);
  assert.equal(documents[0].document.provider, 'fidelity');
});

test('Wealthfront: lists both kinds of period statement and no interim ones', async () => {
  const provider = load('wealthfront', { fetch: async () => json({
    validAccountsToRequestStatement: [{ account_id: 2000001, display_name: 'Example cash' }],
    statements: [
      { externalId: 'a', type: 'STATEMENT', accountId: 2000001, date: '20250430' },
      { externalId: 'b', type: 'GREEN_DOT_STATEMENT', accountId: 2000001, date: '20250504' },
      { externalId: 'c', type: 'INTERIM_STATEMENT', accountId: 2000001, date: '20250420' },
      { externalId: 'd', type: 'CONFIRM', accountId: 2000001, date: '20250420' },
    ],
  }) });
  const { accounts, documents } = plain(await provider.statementImport.list());
  assert.deepEqual(accounts, [{ ref: '2000001', label: 'Example cash', siteAccount: '2000001', number: null }]);
  assert.deepEqual(documents.map((entry) => entry.document.id).sort(), ['a', 'b']);
});

test('Coinbase: offers whole months only, and nothing until it knows the account', async () => {
  const stored = {};
  const browser = { storage: { local: { async get() { return stored; }, async set() {} } } };
  const provider = load('coinbase', { browser });
  await assert.rejects(provider.statementImport.list(), /not calibrated/);
  stored['fsd:coinbase:template'] = { email: 'person@example.test', profile_id: 'example-profile' };
  const { onRequest, accounts, documents } = plain(await provider.statementImport.list());
  assert.equal(onRequest, true);
  assert.equal(accounts[0].siteAccount, 'example-profile');
  assert.equal(documents.at(-1).periodEnd, '2025-04-30');
  assert.equal(documents.at(-1).document.id, 'account:2025-04');
  assert.ok(documents.every((entry) => entry.document.metadata.reportType === 'account'));
});

test('NetBenefits: offers finished quarters, and turns the page into text pf accepts', async () => {
  const { document, DOMParser } = parseHTML(`<html><body><h1>Example Plan</h1><input name="txntoken" value="example">
    <input name="sodClientId" value="EXAMPLE"><input name="sodPlan" value="00001"></body></html>`);
  const provider = load('netbenefits', { document, DOMParser });
  const { documents } = plain(await provider.statementImport.list());
  assert.equal(documents.at(-1).periodEnd, '2025-03-31');
  assert.equal(documents[0].document.metadata.period.start, '2015-07-01');
  assert.ok(documents.every((entry) => entry.document.category === 'STATEMENT'));

  const prepared = provider.statementImport.prepare({ filename: 'NetBenefits/2025-Q1_Statement.html', data: new TextEncoder().encode(
    '<html><body><script>hidden()</script><h2>Your <b>Example</b> Plan</h2><table><tr><th>Beginning Balance</th><td> $1,000.00 </td></tr><tr><td>Ending Balance</td><td>$1,100.00</td></tr></table></body></html>') });
  assert.equal(prepared.filename, 'NetBenefits/2025-Q1_Statement.txt');
  assert.equal(new TextDecoder().decode(prepared.data), 'Your Example Plan\nBeginning Balance\t$1,000.00\nEnding Balance\t$1,100.00\n');
  assert.throws(() => provider.statementImport.prepare({ filename: 'a.html', data: new TextEncoder().encode('<p>None</p>') }), /no readable figures/);
});
