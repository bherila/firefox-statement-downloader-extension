(function initializeInventory(root) {
  'use strict';

  const schema = 'fsd.downloads.v1';
  const providers = ['amz', 'amz-gift-cards', 'coinbase', 'doordash', 'etrade', 'fidelity', 'gcx', 'gcx-cash', 'meritain', 'netbenefits', 'shippo', 'ubs', 'wealthfront'];
  const categories = new Set(['STMT', 'TC', 'AR', 'AC', 'TAX', 'EOB', 'STATEMENTS', 'CONFIRM', 'STATEMENT',
    'TRANSACTIONS', 'gift-card-balance', 'receipt', 'Receipts', 'Invoices', 'statements', 'trade-confirmations', 'ClientStatements',
    'TradeConfirmations', 'TaxDocuments', 'GeneralCorrespondence']);

  function key(provider) {
    if (!providers.includes(provider)) throw new Error('Unknown download provider.');
    return `fsd:${provider}:manifest`;
  }

  async function read(provider) {
    const name = key(provider);
    const value = (await browser.storage.local.get(name))[name];
    if (value === undefined) return [];
    if (value?.schema !== schema || !Array.isArray(value.entries)) throw new Error('Unsupported download inventory.');
    return value.entries;
  }

  // The persistent background page is the sole writer, including across tabs.
  let pending = Promise.resolve();
  function update(provider, change) {
    const write = pending.then(async () => {
      const entries = change(await read(provider));
      await browser.storage.local.set({ [key(provider)]: { schema, entries } });
    });
    pending = write.catch(() => {});
    return write;
  }

  async function digest(bytes) {
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  // A per-install salt keeps exported aliases stable without publishing a
  // predictable hash of a short account number.
  let salt;
  async function loadSalt() {
    const name = 'fsd:downloads:salt';
    const stored = (await browser.storage.local.get(name))[name];
    if (stored) return stored;
    const value = Array.from(crypto.getRandomValues(new Uint8Array(32)));
    await browser.storage.local.set({ [name]: value });
    return value;
  }

  async function alias(provider, kind, value) {
    salt ||= loadSalt().catch((error) => { salt = null; throw error; });
    const input = JSON.stringify([await salt, provider, kind, value]);
    return (await digest(new TextEncoder().encode(input))).slice(0, 32);
  }

  async function record(document, path, bytes, item) {
    const { provider, id, category, rawType, date, scope } = document;
    const entry = {
      provider, id, category, rawType, date, path,
      scope: await alias(provider, 'scope', scope),
      byteLength: bytes.byteLength, sha256: await digest(bytes),
      completedAt: new Date().toISOString(), downloadId: item.id, startedAt: item.startTime,
    };
    await update(provider, (previous) => [...previous.filter((row) => row.id !== id), entry]);
  }

  async function exportManifest() {
    const entries = [];
    for (const provider of providers) {
      for (const row of await read(provider)) {
        // Paths, ids and even subtype labels can contain account information.
        // Do not spread a stored record into an export.
        entries.push({
          provider, id: await alias(provider, 'id', row.id), scope: row.scope,
          path: await alias(provider, 'path', row.path),
          rawType: await alias(provider, 'type', row.rawType),
          category: categories.has(row.category) ? row.category : 'other',
          date: /^\d{4}-\d{2}-\d{2}$/.test(row.date) ? row.date : null,
          byteLength: row.byteLength, sha256: row.sha256,
          completedAt: row.completedAt, downloadId: row.downloadId,
        });
      }
    }
    return { schema, entries };
  }

  root.FinancialStatementDownloader.inventory = { record, read, exportManifest, reset: (provider) => update(provider, () => []) };
})(globalThis);
