'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseHTML } = require('linkedom');
const { buildManifest } = require('../scripts/build.js');
require('../core/runtime.js');
require('../core/batch.js');
require('../providers/ubs.js');
require('../core/ui.js');
const FSD = global.FinancialStatementDownloader;
const provider = FSD.providers.ubs;
const origin = 'https://ols.onesourcesso.ubs.com';
const page = origin + '/CEFSWebApp/dh_statementsreports.do';
const dashboard = origin + '/CEFSWebApp/callhome.do';
const account = 'A2000001';
const types = ['Client_Statement_down', 'CONFIRM_PAGE', 'ADVICES', 'Tax_Reports_down'];
const pdf = '%PDF-1.7\nexample\n%%EOF';

function item(code, id = 'sample', date = '12/31/2024') {
  const query = new URLSearchParams({ DocId: id, RetrieveType: code });
  return { account, documentID: id, descriptionURL: '/CEFSWebApp/mergeDocument.do?' + query,
    [code === types[0] ? 'monthYear' : code === types[3] ? 'publicationDate' : 'tradeDate']: date };
}

function setup(t, list, file = () => new Response(pdf), accounts = [account]) {
  const requests = [];
  t.mock.method(FSD, 'sleep', async () => {});
  t.mock.method(global, 'fetch', async (url, options) => {
    const request = new URL(url);
    assert.equal(request.origin, origin);
    assert.equal(options.credentials, 'include');
    assert.equal(options.redirect, 'error');
    requests.push(request);
    const q = request.searchParams;
    switch (request.pathname) {
      case '/CEFSWebApp/accountList': return Response.json({ accountList: accounts.map((number) => ({ accountNumber: number, accountNumberValue: number })) });
      case '/CEFSWebApp/documentTypeList': return Response.json(types.map((docTypeValue) => ({ docTypeValue })));
      case '/CEFSWebApp/dh_olsprocessor.do': return Response.json(list(q.get('RetrieveType'), q));
      case '/CEFSWebApp/mergeDocument.do': return file();
      default: throw new Error('Unexpected request');
    }
  });
  return requests;
}

const range = { startDate: '2024-12-01', endDate: '2025-01-31', docTypes: types };

test('only the UBS dashboard or reports frame runs the adapter, including when embedded', () => {
  const frame = buildManifest().content_scripts.find((entry) => entry.js.includes('providers/ubs.js'));
  assert.deepEqual(frame.matches, [page + '*', dashboard + '*']);
  assert.ok(provider.matches(dashboard + '?view=example#home'));
  assert.ok(!provider.matches(dashboard + '.bak'));
  assert.ok(!provider.matches(dashboard.replace(origin, 'https://example.test')));
  assert.ok(!provider.matches(origin + '/CEFSWebApp/login.do'));
  assert.equal(frame.all_frames, true);
  assert.ok(provider.matches(page + '?view=example'));
  assert.ok(!provider.matches(page + '.bak'));
  assert.ok(!provider.matches(page.replace(origin, 'https://example.test')));
});

test('opening the dashboard is passive until Bulk download is clicked and remounts only once', async (t) => {
  const requests = setup(t, () => []);
  const { document } = parseHTML('<html><body><h1>Overview</h1></body></html>');
  const prior = { document: global.document, location: global.location, requestAnimationFrame: global.requestAnimationFrame };
  t.after(() => Object.assign(global, prior));
  Object.assign(global, { document, location: { href: dashboard }, requestAnimationFrame: (fn) => fn() });
  assert.ok(provider.isSupportedPage());
  const mounted = FSD.mountProvider(provider);
  const launcher = '[data-fsd-host="ubs-launcher"]';
  document.querySelector(launcher).remove();
  mounted.ensureMounted();
  mounted.ensureMounted();
  assert.equal(document.querySelectorAll(launcher).length, 1);
  assert.equal(requests.length, 0);
  const button = document.querySelector(launcher).shadowRoot.querySelector('button');
  assert.equal(button.textContent, 'Bulk download');
  button.click();
  await new Promise(resolve => setImmediate(resolve));
  const drawer = document.querySelector('[data-fsd-host="ubs-drawer"]').shadowRoot;
  assert.equal(drawer.querySelectorAll('input[type="checkbox"]').length, 4);
  assert.equal(drawer.querySelector('[data-action="find"]').disabled, false);
  assert.equal(drawer.querySelector('[data-action="start"]').disabled, true);
  button.click();
  assert.deepEqual(requests.map(url => url.pathname), ['/CEFSWebApp/documentTypeList']);
  mounted.destroy();
});

test('a multi-year search separates tax years, keeps same-day files distinct and deduplicates repeated results', async (t) => {
  const requests = setup(t, (code, q) => {
    assert.equal(q.get('AcctNum'), account);
    if (code === types[3]) {
      assert.equal(q.get('TaxType'), 'All');
      assert.equal(q.has('searchStartDate'), false);
      return [item(code, q.get('TaxYear'), '02/15/2025')];
    }
    if (q.get('searchStartDate') === '01/01/2025') return [];
    assert.equal(q.get('searchEndDate'), '12/31/2024');
    return [item(code), item(code), item(code, 'other'), item(code, 'earlier', '01/01/2024')];
  });
  const found = await provider.discoverDocuments(range);
  assert.equal(found.length, 8);
  assert.equal(new Set(found.map((d) => d.filename)).size, 8);
  assert.ok(found.some((d) => d.filename.includes('/Tax-Reports/2024/')));
  assert.ok(found.every((d) => !d.filename.includes(account) && !d.id.includes('sample')));
  assert.doesNotMatch(JSON.stringify(found), /mergeDocument|DocId|sample/);
  await assert.rejects(provider.downloadDocument({ id: 'unknown' }), { blocked: true });
  assert.equal(requests.filter((r) => r.pathname.endsWith('mergeDocument.do')).length, 0);
  const result = await provider.downloadDocument(FSD.normalizeDocument('ubs', found[0]));
  assert.equal(new TextDecoder().decode(result.data), pdf);
});

test('wrong accounts, off-site links and changed document ids cannot enter a preview', async (t) => {
  let change;
  setup(t, (code) => [{ ...item(code), ...change }]);
  for (change of [{ account: 'B2000002' }, { descriptionURL: 'https://example.test/file.pdf' }, { documentID: 'changed' }]) {
    await assert.rejects(provider.discoverDocuments(range), /UBS/);
  }
});

test('a sign-in page or refusal stops the batch and is never saved as a PDF', async (t) => {
  let response;
  setup(t, (code) => [item(code)], () => response);
  const [file] = await provider.discoverDocuments({ ...range, endDate: '2024-12-31', docTypes: [types[0]] });
  for (response of [new Response('<html>Sign in</html>'), new Response('slow down', { status: 429 }), new Response('%PDF-partial')]) {
    await assert.rejects(provider.downloadDocument(file), { blocked: true });
  }
});

test('stopping a scan prevents further listing requests', async (t) => {
  const controller = FSD.createStopController();
  const requests = setup(t, () => { controller.stop(); return []; });
  await assert.rejects(provider.discoverDocuments(range, undefined, controller), { stopped: true });
  assert.equal(requests.filter((r) => r.pathname.endsWith('dh_olsprocessor.do')).length, 1);
});

test('default history searches all four types and both accounts through empty years', async (t) => {
  const today = new Date();
  const first = today.getFullYear() - 10;
  const requests = setup(t, (code, q) => {
    const year = q.get('TaxYear') || q.get('searchStartDate').slice(-4);
    if (year !== String(first)) return [];
    return [{ ...item(code, 'shared', '01/31/' + first), account: q.get('AcctNum') }];
  }, undefined, [account, 'B2000002']);
  const { document } = parseHTML('<html><body><div></div></body></html>');
  const box = document.querySelector('div');
  provider.renderControls(box, await provider.loadState());
  const options = await provider.readOptions(box);
  assert.deepEqual(options.docTypes, types);
  assert.equal(options.startDate, first + '-01-01');
  assert.equal(options.endDate, [today.getFullYear(), FSD.pad2(today.getMonth() + 1), FSD.pad2(today.getDate())].join('-'));
  const docs = await provider.discoverDocuments(options);
  assert.equal(docs.length, 8);
  const searches = requests.filter((url) => url.searchParams.has('RetrieveType'));
  const partialJanuary = today.getMonth() === 0 && today.getDate() < 31;
  assert.equal(searches.length, 2 * 4 * 11 - (partialJanuary ? 2 : 0));
  assert.equal(searches.filter((url) => url.searchParams.get('TaxYear') === String(today.getFullYear())).length, 2);
  assert.equal(box.querySelectorAll('input[type=checkbox]').length, 4);
  box.querySelector('input[name=startDate]').value = 'invalid';
  await assert.rejects(provider.readOptions(box), /date/i);
});

test('statement searches use month boundaries without shortening advice searches or including earlier statements', async (t) => {
  const requests = setup(t, (code, q) => {
    if (code === types[2]) return [item(code, 'advice', '03/14/2024')];
    if (q.get('searchStartDate') !== '02/01/2024' || q.get('searchEndDate') !== '02/29/2024') return [];
    return [item(code, 'early', '01/31/2024'), item(code, 'included', '02/29/2024')];
  });
  const found = await provider.discoverDocuments({
    startDate: '2024-02-10', endDate: '2024-03-14', docTypes: [types[0], types[2]],
  });
  assert.deepEqual(found.map(d => d.date).sort(), ['2024-02-29', '2024-03-14']);
  const advice = requests.find(r => r.searchParams.get('RetrieveType') === types[2]);
  assert.equal(advice.searchParams.get('searchStartDate'), '02/10/2024');
  assert.equal(advice.searchParams.get('searchEndDate'), '03/14/2024');
});

test('partial January does not request an inverted statement window or lose December', async (t) => {
  const requests = setup(t, code => [item(code)]);
  const found = await provider.discoverDocuments({ ...range, endDate: '2025-01-10', docTypes: [types[0]] });
  assert.equal(found.length, 1);
  assert.deepEqual(requests.filter(r => r.searchParams.has('RetrieveType')).map(r => r.searchParams.get('searchEndDate')), ['12/31/2024']);
});

test('undated confirmation notices stay distinct and do not hide dated trades or bypass link validation', async (t) => {
  const notices = [item(types[1], 'one', ''), item(types[1], 'two', null)];
  setup(t, code => [...notices, item(code, 'trade', ' 2/1/2024 '), item(code, 'early', '1/31/2024')]);
  const window = { startDate: '2024-02-01', endDate: '2024-02-28', docTypes: [types[1]] };
  const docs = await provider.discoverDocuments(window);
  assert.equal(docs.length, 3);
  assert.equal(new Set(docs.map(d => d.filename)).size, 3);
  assert.equal(docs.filter(d => d.date === '2024-02-01').length, 1);
  const unknown = docs.filter(d => !d.date);
  assert.equal(unknown.length, 2);
  for (const d of unknown) {
    assert.match(d.filename, /\/Confirmations\/2024\/undated_/);
    assert.equal(FSD.normalizeDocument('ubs', d).date, undefined);
  }
  notices[0].descriptionURL = 'https://example.test/invalid';
  await assert.rejects(provider.discoverDocuments(window), /document link/);
});

test('a missing statement date remains an error', async (t) => {
  setup(t, code => [item(code, 'example', '')]);
  await assert.rejects(provider.discoverDocuments({ ...range, docTypes: [types[0]] }), /document date/);
});

test('notices prefer a valid publication date to an invalid trade date and report unparseable dates', async (t) => {
  const messages = [];
  setup(t, code => [{ ...item(code, 'dated', 'N/A'), publicationDate: '2024-12-09' }, item(code, 'unknown', '02/31/2024')]);
  const docs = await provider.discoverDocuments({ ...range, endDate: '2024-12-31', docTypes: [types[1]] }, m => messages.push(m.message));
  assert.deepEqual(docs.map(d => d.date), ['2024-12-09', undefined]);
  assert.match(messages.at(-1), /^1 undated/);
});

test('the UBS guide index follows the available document choices and ships in the archive', () => {
  const fs = require('node:fs');
  const guides = require('../docs/guides/institutions.json');
  const entry = guides.find(guide => guide.id === provider.id);
  assert.deepEqual(entry.documents, provider.docTypes.map(type => type.label));
  const guide = fs.readFileSync(require('node:path').join(__dirname, '../docs/guides', entry.guide), 'utf8');
  for (const label of entry.documents) assert.ok(guide.includes(label));
  assert.ok(require('../scripts/build.js').assets.includes('docs'));
});
