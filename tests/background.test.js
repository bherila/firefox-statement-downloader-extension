'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const backgroundPath = require.resolve('../background.js');

function loadBackground() {
  const captured = {
    messages: null,
    request: null,
    downloadCreated: null,
    downloadChanged: null,
    stored: {},
  };
  global.browser = {
    webRequest: {
      onBeforeRequest: {
        addListener(listener) { captured.request = listener; },
      },
    },
    storage: {
      local: {
        async get(keys) { return Object.fromEntries([keys].flat().filter((key) => key in captured.stored).map((key) => [key, captured.stored[key]])); },
        async set(values) { Object.assign(captured.stored, values); },
      },
    },
    downloads: {
      onCreated: {
        addListener(listener) { captured.downloadCreated = listener; },
      },
      onChanged: {
        addListener(listener) { captured.downloadChanged = listener; },
      },
      async download() { return 1; },
      async search() { return []; },
    },
    runtime: {
      onMessage: {
        addListener(listener) { captured.messages = listener; },
      },
    },
  };
  delete require.cache[backgroundPath];
  for (const file of ['../core/runtime.js', '../core/download-inventory.js']) {
    delete require.cache[require.resolve(file)];
    require(file);
  }
  require(backgroundPath);
  return captured;
}

test.afterEach(() => {
  delete require.cache[backgroundPath];
  delete global.browser;
  delete global.FinancialStatementDownloader;
});

test('captures Coinbase calibration into provider-scoped storage', async () => {
  const captured = loadBackground();
  const body = new TextEncoder().encode(JSON.stringify({
    email: 'person@example.com',
    profile_id: 'profile-1',
    proof_token: 'proof',
  }));

  captured.request({ requestBody: { raw: [{ bytes: body }] } });
  await Promise.resolve();

  assert.deepEqual(captured.stored['fsd:coinbase:template'], {
    email: 'person@example.com',
    profile_id: 'profile-1',
    proof_token: 'proof',
  });
});

test('arms a PDF download watch before a site-triggered download', async () => {
  const captured = loadBackground();
  const sender = { tab: { id: 7 }, url: 'https://www.wealthfront.com/documents' };
  const started = await captured.messages({ action: 'startDownloadWatch', extension: '.pdf' }, sender);

  captured.downloadCreated({
    id: 42,
    filename: '/Downloads/Wealthfront/statement.pdf',
    url: 'https://example.test/download?id=1',
    referrer: 'https://www.wealthfront.com/documents',
  });
  captured.downloadChanged({ id: 42, state: { current: 'complete' } });
  const finished = await captured.messages({
    action: 'finishDownloadWatch',
    watchId: started.watchId,
    timeoutMs: 1000,
  });

  assert.deepEqual(finished, {
    ok: true,
    downloadId: 42,
    filename: '/Downloads/Wealthfront/statement.pdf',
    url: 'https://example.test/download?id=1',
  });
});

test('ignores a PDF created by an unrelated referrer origin', async () => {
  const captured = loadBackground();
  const sender = { tab: { id: 7 }, url: 'https://www.wealthfront.com/documents' };
  const started = await captured.messages({ action: 'startDownloadWatch', extension: '.pdf' }, sender);

  captured.downloadCreated({
    id: 50,
    filename: '/Downloads/unrelated.pdf',
    url: 'https://files.example.test/unrelated.pdf',
    referrer: 'https://unrelated.example.test/reports',
  });
  captured.downloadChanged({ id: 50, state: { current: 'complete' } });

  const cancelled = captured.messages({ action: 'finishDownloadWatch', watchId: started.watchId, timeoutMs: 1000 });
  await captured.messages({ action: 'cancelDownloadWatch', watchId: started.watchId });
  assert.deepEqual(await cancelled, { ok: false, error: 'download watch cancelled' });
});

test('ignores a referrer-less PDF when the watch has a known page origin', async () => {
  const captured = loadBackground();
  const sender = { tab: { id: 7 }, url: 'https://www.wealthfront.com/documents' };
  const started = await captured.messages({ action: 'startDownloadWatch', extension: '.pdf' }, sender);

  captured.downloadCreated({
    id: 54,
    filename: '/Downloads/uncorrelated.pdf',
    url: 'https://files.example.test/uncorrelated.pdf',
  });
  captured.downloadChanged({ id: 54, state: { current: 'complete' } });

  const finishing = captured.messages({
    action: 'finishDownloadWatch', watchId: started.watchId, timeoutMs: 1000,
  });
  await captured.messages({ action: 'cancelDownloadWatch', watchId: started.watchId });
  assert.deepEqual(await finishing, { ok: false, error: 'download watch cancelled' });
});

test('claims at most one origin-matching watch', async () => {
  const captured = loadBackground();
  const wealthfront = await captured.messages(
    { action: 'startDownloadWatch', extension: '.pdf' },
    { tab: { id: 7 }, url: 'https://www.wealthfront.com/documents' },
  );
  const fidelity = await captured.messages(
    { action: 'startDownloadWatch', extension: '.pdf' },
    { tab: { id: 8 }, url: 'https://digital.fidelity.com/documents' },
  );

  captured.downloadCreated({
    id: 51,
    filename: '/Downloads/statement.pdf',
    url: 'https://files.example.test/statement.pdf',
    referrer: 'https://digital.fidelity.com/documents',
  });
  captured.downloadChanged({ id: 51, state: { current: 'complete' } });

  assert.deepEqual(await captured.messages({
    action: 'finishDownloadWatch', watchId: fidelity.watchId, timeoutMs: 1000,
  }), {
    ok: true,
    downloadId: 51,
    filename: '/Downloads/statement.pdf',
    url: 'https://files.example.test/statement.pdf',
  });

  const unclaimed = captured.messages({
    action: 'finishDownloadWatch', watchId: wealthfront.watchId, timeoutMs: 1000,
  });
  await captured.messages({ action: 'cancelDownloadWatch', watchId: wealthfront.watchId });
  assert.deepEqual(await unclaimed, { ok: false, error: 'download watch cancelled' });
});

test('rejects a concurrent watch for the same page scope', async () => {
  const captured = loadBackground();
  const sender = { tab: { id: 7 }, url: 'https://www.wealthfront.com/documents' };
  const first = await captured.messages({ action: 'startDownloadWatch', extension: '.pdf' }, sender);
  const second = await captured.messages({ action: 'startDownloadWatch', extension: '.pdf' }, sender);

  assert.equal(first.ok, true);
  assert.deepEqual(second, {
    ok: false,
    error: 'a matching download watch is already active',
  });
  await captured.messages({ action: 'cancelDownloadWatch', watchId: first.watchId });
});

test('does not finish successfully until the claimed download completes', async () => {
  const captured = loadBackground();
  const started = await captured.messages(
    { action: 'startDownloadWatch', extension: '.pdf' },
    { tab: { id: 7 }, url: 'https://www.wealthfront.com/documents' },
  );
  captured.downloadCreated({
    id: 52,
    filename: '/Downloads/statement.pdf',
    url: 'https://files.example.test/statement.pdf',
    referrer: 'https://www.wealthfront.com/documents',
  });

  let settled = false;
  const finishing = captured.messages({
    action: 'finishDownloadWatch', watchId: started.watchId, timeoutMs: 1000,
  }).then((result) => {
    settled = true;
    return result;
  });
  await Promise.resolve();
  assert.equal(settled, false);

  captured.downloadChanged({ id: 52, state: { current: 'complete' } });
  assert.equal((await finishing).ok, true);
});

test('reports an interrupted claimed download as a failure', async () => {
  const captured = loadBackground();
  const started = await captured.messages(
    { action: 'startDownloadWatch', extension: '.pdf' },
    { tab: { id: 7 }, url: 'https://www.wealthfront.com/documents' },
  );
  captured.downloadCreated({
    id: 53,
    filename: '/Downloads/statement.pdf',
    url: 'https://files.example.test/statement.pdf',
    referrer: 'https://www.wealthfront.com/documents',
  });
  captured.downloadChanged({
    id: 53,
    state: { current: 'interrupted' },
    error: { current: 'NETWORK_FAILED' },
  });

  assert.deepEqual(await captured.messages({
    action: 'finishDownloadWatch', watchId: started.watchId, timeoutMs: 1000,
  }), {
    ok: false,
    error: 'download interrupted: NETWORK_FAILED',
    downloadId: 53,
  });
});

function downloadHarness(t) {
  const captured = loadBackground();
  const changes = new Set();
  const erasures = new Set();
  const events = (listeners) => ({
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
  });
  const downloads = global.browser.downloads;
  downloads.onChanged = events(changes);
  downloads.onErased = events(erasures);
  let state = 'in_progress';
  let filename = '/Downloads/sample.pdf';
  downloads.search = async (query) => query.id === 1 && state
    ? [{ id: 1, state, filename, exists: true, fileSize: 5 }] : [];
  const revoke = t.mock.method(URL, 'revokeObjectURL');
  return {
    stored: captured.stored,
    messages: captured.messages,
    start: (extra = {}) => captured.messages({ action: 'downloadData', data: [37, 80, 68, 70, 45], filename: 'sample.pdf', ...extra }),
    async change(next, path = filename) {
      state = next;
      filename = path;
      for (const fn of changes) fn({ id: 1, state: { current: state } });
    },
    erase() { for (const fn of erasures) fn(1); },
    clean() {
      assert.equal(revoke.mock.callCount(), 1);
      assert.equal(changes.size + erasures.size, 0);
    },
  };
}

for (const terminal of ['complete', 'interrupted', 'erased', 'missing', 'timeout']) {
  test('byte download waits for Firefox and cleans up on ' + terminal, async (t) => {
    const harness = downloadHarness(t);
    if (terminal === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    if (terminal === 'missing') await harness.change(null);
    let settled = false;
    const pending = harness.start().then((result) => { settled = true; return result; });
    await new Promise(setImmediate);
    if (terminal !== 'missing') assert.equal(settled, false);
    if (terminal === 'erased') harness.erase();
    else if (terminal === 'timeout') t.mock.timers.tick(120000);
    else await harness.change(terminal);
    assert.equal((await pending).ok, terminal === 'complete');
    harness.clean();
  });
}

test('a fast URL download can finish before the id arrives', async (t) => {
  const captured = loadBackground();
  global.browser.downloads.onErased = { addListener() {}, removeListener() {} };
  global.browser.downloads.onChanged.removeListener = () => {};
  global.browser.downloads.search = async ({ id }) => id === 1 ? [{ id, state: 'interrupted' }] : [];
  t.mock.method(global, 'fetch', async () => new Response('%PDF-'));
  const result = await captured.messages({ action: 'download', document: { provider: 'coinbase' },
    filename: 'sample.pdf', url: global.FinancialStatementDownloader.amz.reportsOrigin + '/sample.pdf' },
  { url: 'https://accounts.coinbase.com/statements/pro' });
  assert.equal(result.ok, false);
  assert.match(result.error, /interrupted/);
});

test('only completed bytes get a local manifest and exports omit private fields', async (t) => {
  const h = downloadHarness(t);
  const document = { provider: 'fidelity', id: 'private-id', scope: 'private-account',
    date: '2026-01-01', rawType: 'private-type', category: 'STMT', token: 'private-token' };
  const filename = 'private-folder/sample.pdf';
  const save = async (state) => {
    await h.change(state, '/Downloads/' + filename);
    return h.start({ document, filename });
  };
  assert.equal((await save('interrupted')).ok, false);
  assert.deepEqual(h.stored, {});
  assert.equal((await save('complete')).ok, true);
  const entry = h.stored['fsd:fidelity:manifest'].entries[0];
  assert.equal(entry.id, document.id);
  assert.equal(entry.path, filename);
  assert.equal(entry.byteLength, 5);
  assert.equal(entry.sha256, require('node:crypto').createHash('sha256').update('%PDF-').digest('hex'));
  assert.equal(entry.downloadId, 1);
  assert.equal(entry.rawType, document.rawType);
  assert.ok(!JSON.stringify(entry).includes('private-token'));
  const inventory = await global.FinancialStatementDownloader.inventory.exportManifest();
  assert.equal(inventory.schema, 'fsd.downloads.v1');
  assert.equal(inventory.entries.length, 1);
  assert.equal(inventory.entries[0].sha256, entry.sha256);
  assert.doesNotMatch(JSON.stringify(inventory), /private-/);
});

test('inventory serializes concurrent writes, replaces a retry and preserves unknown versions', async () => {
  const { stored } = loadBackground();
  const inventory = global.FinancialStatementDownloader.inventory;
  const save = (id, n) => inventory.record({ provider: 'etrade', id, scope: 'sample' }, 'sample.pdf',
    new Uint8Array([n]), { id: n });
  await Promise.all([save('a', 1), save('b', 2)]);
  await save('a', 3);
  const records = await inventory.read('etrade');
  assert.deepEqual(records.map((entry) => entry.downloadId), [2, 3]);
  stored['fsd:etrade:manifest'] = { schema: 'future' };
  await assert.rejects(save('a', 4), /Unsupported/);
  assert.equal(stored['fsd:etrade:manifest'].schema, 'future');
});

test('a matching name alone never proves identity and a lost history record is reported', async (t) => {
  const h = downloadHarness(t);
  const document = { provider: 'fidelity', id: 'a', category: 'STMT' };
  const check = () => h.messages({ action: 'checkDownloaded', document, relPath: 'sample.pdf' });
  await h.change('complete');
  const search = global.browser.downloads.search;
  global.browser.downloads.search = async (query) => query.id ? search(query) : search({ id: 1 });
  assert.equal((await check()).exists, false);
  global.browser.downloads.search = search;
  assert.equal((await h.start({ document })).ok, true);
  global.browser.downloads.search = async () => search({ id: 1 });
  assert.equal((await check()).exists, true);
  global.browser.downloads.search = async () => [{ id: 1, filename: '/Downloads/sample.pdf', state: 'complete', exists: false }];
  assert.equal((await check()).exists, false);
  global.browser.downloads.search = async () => [];
  assert.match((await check()).error, /history/i);
});

test('Firefox changing the path after a race is visible and never recorded as canonical', async (t) => {
  const h = downloadHarness(t);
  await h.change('complete', '/Downloads/sample (1).pdf');
  const result = await h.start({ document: { provider: 'fidelity', id: 'a' } });
  assert.match(result.error, /different name/);
  assert.deepEqual(h.stored, {});
});

test('occupied natural and alternate paths stop before fetching, even after resetting progress', async (t) => {
  const h = downloadHarness(t);
  const document = { provider: 'wealthfront', id: 'report' };
  const alternate = await global.FinancialStatementDownloader.identityPath('sample.pdf', document.id);
  const fetch = t.mock.method(global, 'fetch', async () => new Response('%PDF-'));
  global.browser.downloads.search = async () => ['sample.pdf', alternate].map((filename) => ({
    state: 'complete', exists: true, filename: '/Downloads/' + filename,
  }));
  const result = await h.messages({ action: 'download', url: 'https://www.wealthfront.com/documents/sample',
    document, filename: 'sample.pdf' }, { url: 'https://www.wealthfront.com/documents' });
  assert.match(result.error, /occupied/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('only a matching authenticated origin may supply report bytes, without a second fetch', async (t) => {
  const h = downloadHarness(t);
  const fetch = t.mock.method(global, 'fetch', async () => new Response('%PDF-'));
  await h.change('complete');
  const message = { action: 'download', url: 'https://www.wealthfront.com/documents/sample',
    filename: 'sample.pdf', document: { provider: 'wealthfront', id: 'doc', scope: 'example' } };
  const wrong = await h.messages(message, { url: 'https://example.test/' });
  assert.equal(wrong.ok, false);
  assert.equal(fetch.mock.callCount(), 0);
  const saved = await h.messages(message, { url: 'https://www.wealthfront.com/documents' });
  assert.equal(saved.ok, true);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(fetch.mock.calls[0].arguments[1].credentials, 'include');
  assert.doesNotMatch(JSON.stringify(h.stored), /https:/);
});

for (const [key, category] of [['gcx', 'Receipts'], ['gcxCash', 'gift-card-balance']]) {
  test('GCX inventory supports history, JSON downloads, private export and reset for ' + key, async (t) => {
    const h = downloadHarness(t);
    delete require.cache[require.resolve('../providers/gcx.js')];
    require('../providers/gcx.js');
    const { providers, inventory } = global.FinancialStatementDownloader;
    const provider = providers[key].id;
    const document = { provider, category, id: 'EXAMPLEORDERABC', scope: 'private-account' };
    const filename = 'GCX/EXAMPLEORDERABC.json';
    const check = () => h.messages({ action: 'checkDownloaded', document, relPath: filename });
    assert.deepEqual(await check(), { exists: false, filename });
    await h.change('complete', '/Downloads/' + filename);
    const save = () => h.start({ document, filename, data: Array.from(new TextEncoder().encode('[123]')), contentType: 'application/json' });
    assert.equal((await save()).ok, true);
    const search = global.browser.downloads.search;
    global.browser.downloads.search = () => search({ id: 1 });
    assert.equal((await check()).exists, true);
    assert.equal((await save()).skipped, true);
    const exported = await inventory.exportManifest();
    assert.equal(exported.entries[0].category, category);
    assert.doesNotMatch(JSON.stringify(exported), /EXAMPLEORDERABC|private-account/);
    assert.equal((await h.messages({ action: 'resetDownloadInventory', provider })).ok, true);
    assert.deepEqual(await inventory.read(provider), []);
    await assert.rejects(inventory.read('unknown'), /Unknown download provider/);
  });
}

test('a UBS preview goes through the batch, saves once, skips the retry and resets', async (t) => {
  const h = downloadHarness(t);
  global.browser.runtime.sendMessage = h.messages;
  for (const file of ['../core/batch.js', '../core/storage.js', '../providers/ubs.js']) {
    delete require.cache[require.resolve(file)];
    require(file);
  }
  const fsd = global.FinancialStatementDownloader;
  const provider = fsd.providers.ubs;
  const pdf = '%PDF-1.7\nexample\n%%EOF';
  let fetched = 0;
  t.mock.method(fsd, 'sleep', async () => {});
  t.mock.method(global, 'fetch', async (url) => {
    if (url.endsWith('/accountList')) return Response.json({ accountList: [{ accountNumber: 'A2000001', accountNumberValue: 'A2000001' }] });
    if (url.includes('/dh_olsprocessor.do?')) return Response.json([{
      account: 'A2000001', monthYear: '01/31/2025', documentID: 'private-id',
      descriptionURL: '/CEFSWebApp/mergeDocument.do?DocId=private-id&RetrieveType=Client_Statement_down',
    }]);
    fetched++;
    return new Response(pdf);
  });
  const documents = await provider.discoverDocuments({ startDate: '2025-01-01', endDate: '2025-01-31', docTypes: ['Client_Statement_down'] });
  let saved;
  global.browser.downloads.download = async ({ filename }) => {
    saved = { id: 1, state: 'complete', filename: '/Downloads/' + filename, exists: true, fileSize: pdf.length };
    return saved.id;
  };
  global.browser.downloads.search = async () => saved ? [saved] : [];
  const run = () => fsd.runBatch({ provider, options: { documents, attempts: 1 } });
  assert.equal((await run()).downloaded, 1);
  assert.equal((await run()).skipped, 1);
  assert.equal(fetched, 1);
  const exported = await fsd.inventory.exportManifest();
  assert.equal(exported.entries[0].category, 'STMT');
  assert.doesNotMatch(JSON.stringify(h.stored), /private-id|mergeDocument|A2000001/);
  await h.messages({ action: 'resetDownloadInventory', provider: provider.id });
  assert.deepEqual(await fsd.inventory.read(provider.id), []);
  h.clean();
});
