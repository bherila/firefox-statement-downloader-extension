(function initializePfImports(root) {
  'use strict';

  const FSD = root.FinancialStatementDownloader || {};
  const MAX_BYTES = 20 * 1024 * 1024;
  // The site key comes from the page that asked, never from its message.
  const SITES = [
    { site: 'fidelity', page: /^https:\/\/digitalservices\.fidelity\.com\/navigate\/ent-documentcenter\// },
    { site: 'etrade', page: /^https:\/\/us\.etrade\.com\/etx\/pxy\/accountdocs/ },
    { site: 'wealthfront', page: /^https:\/\/www\.wealthfront\.com\/documents/ },
    { site: 'coinbase', page: /^https:\/\/accounts\.coinbase\.com\/statements\/pro/ },
    { site: 'netbenefits', page: /^https:\/\/workplaceservices\.fidelity\.com\/mybenefits\/savings2\// },
  ];
  // Some sites change pages without loading a new one, so a sender's address can be an earlier page's.
  const RECEIPT_SITES = [
    { marketplace: 'gcx.app', page: /^https:\/\/gcx\.app\/my_orders\/?(?:[?#]|$)/ },
    { marketplace: 'doordash.com', page: /^https:\/\/www\.doordash\.com\// },
    { marketplace: 'goshippo.com', page: /^https:\/\/apps\.goshippo\.com\// },
  ];
  const CASH_SITES = [{ page: /^https:\/\/gcx\.app\/my_raise_cash\/?(?:[?#]|$)/ }];
  const MAX_RECEIPTS = 10;
  const MAX_RECEIPT_BYTES = 512 * 1024;
  const CONFIRMED = ['account_number', 'confirmed_link'];

  function looksLikePdf(bytes) {
    return bytes.length > 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
  }

  function pageOf(sender, sites) {
    if (!sender?.tab || sender.tab.incognito || sender.frameId !== 0 || typeof sender.url !== 'string') return null;
    return sites.find((entry) => entry.page.test(sender.url)) || null;
  }

  const siteOf = (sender) => pageOf(sender, SITES)?.site || null;
  const marketplaceOf = (sender) => pageOf(sender, RECEIPT_SITES)?.marketplace || null;

  /** Waits out pf's rate limits, but gives up after a few so a run can't hang for hours. */
  async function withinLimits(operation) {
    let refused = null;
    let tries = 0;
    try {
      return await FSD.importClient.withRateLimitRetry(async () => {
        try { return await operation(); } catch (error) { refused = error; throw error; }
      }, { check: async () => { tries += 1; return tries <= 5; } });
    } catch (error) {
      throw refused || error;
    }
  }

  function warningText(warning, accounts) {
    const count = warning.context?.count;
    // Keep the original block reference when one file covers several accounts.
    if (accounts === 1 && warning.code === 'duplicates_detected' && warning.severity === 'info' && Number.isSafeInteger(count) && count > 0) {
      return `${count} ${count === 1 ? 'transaction' : 'transactions'} already in the ledger will be skipped.`;
    }
    return String(warning.message || warning.code || '');
  }

  /** What the page needs to show for a statement that waits. The digest that approves it stays here. */
  function present(item) {
    const { preview } = item;
    return {
      id: item.id,
      title: item.title,
      ready: preview.apply_ready === true && typeof preview.confirm === 'string',
      period: { from: preview.statement?.period_start || null, to: preview.statement?.period_end || null },
      totalsAgree: preview.verification?.passed ?? null,
      accountWarning: (preview.warnings || []).some((warning) => Number.isInteger(warning.context?.block)),
      warnings: (preview.warnings || []).map((warning) => ({ severity: warning.severity, message: warningText(warning, preview.accounts?.length) })),
      accounts: (preview.accounts || []).map((block) => ({
        block: block.block,
        name: block.account_name || block.institution || 'Account',
        last4: block.account_number_last4 || null,
        opening: block.opening_balance ?? null,
        closing: block.closing_balance ?? null,
        added: block.transactions?.new ?? null,
        settled: CONFIRMED.includes(block.account?.method) && block.account?.status === 'matched',
        accountId: block.account?.matched?.acct_id ?? null,
        candidates: (block.account?.candidates || []).map((candidate) => candidate.acct_id),
      })),
    };
  }

  function createPfImports(client, options = {}) {
    const call = options.retry || withinLimits;
    const waiting = new Map();
    let nextId = 1;

    async function queue(item, purpose, jobType) {
      const result = await call(() => client.queue(item.reference, purpose, jobType, jobType === 'finance_transactions' ? item.accountId : null));
      return { outcome: result?.deduplicated === true ? 'already_queued' : 'queued' };
    }

    async function settle(item, approved = false) {
      const preview = await call(() => client.preview(item.reference, item.hints));
      if (preview.status === 'failed') throw new Error(preview.error?.message || 'pf could not read this statement.');
      if (preview.status === 'already_imported') {
        waiting.delete(item.id);
        return { outcome: 'already' };
      }
      if (preview.status === 'unsupported') {
        const fallback = preview.fallback || {};
        const outcome = await queue(item, 'finance_statement', fallback.job_type === 'document_extract' ? 'document_extract' : 'finance_transactions');
        waiting.delete(item.id);
        return outcome;
      }
      item.preview = preview;
      // pf decides what is clean: every account confirmed, printed totals agree, no warning at all.
      // An owner who just chose the accounts has approved those, so only the warnings can still hold it.
      const nothingLeft = preview.clean === true || (approved && (preview.warnings || []).length === 0 && preview.verification?.passed === true);
      if (preview.apply_ready === true && typeof preview.confirm === 'string' && nothingLeft) return apply(item);
      waiting.set(item.id, item);
      return { outcome: 'waiting', item: present(item) };
    }

    async function apply(item) {
      await call(() => client.apply(item.preview.preview_id, item.preview.confirm));
      waiting.delete(item.id);
      return { outcome: 'imported' };
    }

    async function importStatement({ bytes, filename, title, accountIds }) {
      if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_BYTES) throw new Error('The statement is empty or larger than 20 MiB.');
      const item = { id: `s${nextId}`, title, reference: null, hints: [], preview: null,
        accountId: accountIds.length === 1 ? accountIds[0] : null };
      nextId += 1;
      // pf's parsers read PDFs. Anything else goes to its import queue for review.
      const purpose = looksLikePdf(bytes) ? 'finance_statement' : 'finance_import';
      item.reference = await call(() => client.upload(bytes, filename, purpose));
      return purpose === 'finance_import' ? queue(item, purpose, 'finance_transactions') : settle(item);
    }

    /** The owner reviewed one statement: save the accounts they chose, then import it. */
    async function approve(id, choices) {
      const item = waiting.get(id);
      if (!item) throw new Error('This statement is no longer waiting. Get missing statements again.');
      const learned = new Set();
      let changed = false;
      for (const block of item.preview.accounts || []) {
        if (CONFIRMED.includes(block.account?.method) && block.account?.status === 'matched') continue;
        const accountId = choices[block.block] ?? block.account?.matched?.acct_id;
        if (!Number.isSafeInteger(accountId) || accountId < 1) throw new Error('Choose a pf account for every account in this statement.');
        if (block.number_key) {
          await call(() => client.linkPrintedNumber(item.preview.preview_id, block.block, accountId));
          learned.add(block.number_key);
          changed = true;
        } else if (!item.hints.some((hint) => hint.block === block.block && hint.account_id === accountId)) {
          item.hints = [...item.hints.filter((hint) => hint.block !== block.block), { block: block.block, account_id: accountId }];
          changed = true;
        }
      }
      let result;
      if (changed) result = await settle(item, true);
      else if (item.preview.apply_ready === true && typeof item.preview.confirm === 'string') {
        result = await apply(item).catch((error) => {
          // pf's data moved on since the preview. Show the new one instead of approving it unseen.
          if (!['stale_preview', 'preview_expired'].includes(error.code)) throw error;
          return settle(item);
        });
      }
      else throw new Error('pf can’t import this statement as it is. See its warnings.');

      const others = [];
      if (learned.size) {
        // Older statements of the same account usually wait for the same answer.
        for (const other of [...waiting.values()]) {
          if (other === item || !(other.preview.accounts || []).some((block) => learned.has(block.number_key))) continue;
          try {
            others.push({ id: other.id, title: other.title, ...await settle(other) });
          } catch (error) {
            others.push({ id: other.id, title: other.title, outcome: 'failed', error: error.message || 'Import failed.' });
          }
        }
      }
      return { ...result, others };
    }

    return { importStatement, approve, clear: () => waiting.clear(), waiting: () => waiting.size };
  }

  /** Stores receipts a page read in pf, together or not at all. */
  async function importReceipts(client, marketplace, receipts, call = withinLimits) {
    if (!Array.isArray(receipts) || !receipts.length || receipts.length > MAX_RECEIPTS) throw new Error('Send between one and ten receipts.');
    const files = receipts.map((receipt) => {
      const id = receipt?.order_id;
      const validId = marketplace === 'gcx.app'
        ? typeof id === 'string' && /^[A-Z0-9]{10}(?:[A-Z0-9]{5})?$/.test(id)
        : /^[a-z0-9]{1,64}$/.test(String(id));
      if (receipt?.marketplace !== marketplace || !validId) throw new Error('A receipt is from another site.');
      // The same bytes the browsing queue sends, so pf recognizes a receipt it already has.
      const bytes = new TextEncoder().encode(JSON.stringify(receipt, null, 2));
      if (bytes.length > MAX_RECEIPT_BYTES) throw new Error('A receipt is larger than pf accepts.');
      return { bytes, filename: `${marketplace.split('.')[0]}-${receipt.order_id}.json` };
    });
    const references = [];
    for (const ticket of await call(() => client.tickets(files, 'finance_import'))) references.push(await call(() => client.put(ticket)));
    const results = await call(() => client.importReceipts(references));
    return { duplicates: results.filter((result) => result.duplicate === true).length };
  }

  async function importGcxCash(client, snapshot) {
    if (snapshot?.schema !== 'gcx.cash.v1' || snapshot.marketplace !== 'gcx.app') throw new Error('Expected a GCX Cash page.');
    const bytes = new TextEncoder().encode(JSON.stringify(snapshot, null, 2));
    if (bytes.length > MAX_RECEIPT_BYTES) throw new Error('This balance page is too large.');
    const reference = await client.upload(bytes, 'gcx-cash.json', 'finance_import');
    return client.importCashSnapshot(reference);
  }

  function start() {
    const { browser } = root;
    const client = FSD.pfClient.createPfClient();
    const imports = createPfImports(client);
    const OPTIONS_URL = browser.runtime.getURL('options.html');
    const access = () => browser.permissions.contains({ origins: [`${FSD.pfClient.ORIGIN}/*`] });
    const reply = (operation) => Promise.resolve().then(operation).then((/** @type {any} */ result) => ({ ok: true, ...result }))
      .catch((error) => ({ ok: false, error: error.message || 'pf request failed.', signIn: error.code === 'pf_sign_in', status: error.status }));
    const ids = (value) => (Array.isArray(value) ? value.filter((id) => Number.isSafeInteger(id) && id > 0) : []);

    function disconnect() {
      client.disconnect();
      imports.clear();
    }

    async function connect() {
      if (!await access()) return { needsAccess: true, connected: false };
      await client.connect();
      return { connected: true };
    }

    browser.runtime.onMessage.addListener((message, sender) => {
      if (!message || typeof message.action !== 'string' || !message.action.startsWith('pf')) return undefined;
      const settings = sender?.url === OPTIONS_URL && !sender.tab?.incognito;
      const site = siteOf(sender);
      const marketplace = marketplaceOf(sender);
      const cash = pageOf(sender, CASH_SITES);
      if (!settings && !site && !marketplace && !cash) return undefined;
      if (message.action === 'pfStatus') return reply(async () => ({ connected: client.connected() }));
      if (message.action === 'pfConnect') return reply(connect);
      if (message.action === 'pfDisconnect' && settings) return reply(async () => { disconnect(); });
      if (!site && !marketplace && !cash) return undefined;
      if (message.action === 'pfOpenSettings') return reply(async () => { await browser.runtime.openOptionsPage(); });
      if (cash) return message.action === 'pfImportGcxCash' ? reply(() => importGcxCash(client, message.snapshot)) : undefined;
      if (marketplace) {
        if (message.action === 'pfCompareReceipts') {
          return reply(async () => ({ orders: await withinLimits(() => client.compareReceipts(marketplace, message.orderIds)) }));
        }
        if (message.action === 'pfImportReceipts') return reply(() => importReceipts(client, marketplace, message.receipts));
        return undefined;
      }
      if (message.action === 'pfAccounts') return reply(async () => ({ accounts: await client.accounts() }));
      if (message.action === 'pfCompare') {
        return reply(async () => ({ result: await withinLimits(() => client.compare({
          site, accounts: message.accounts, documents: message.documents })) }));
      }
      if (message.action === 'pfLinkSiteAccount') {
        return reply(async () => { await withinLimits(() => client.linkSiteAccount(site, message.siteAccount, message.accountId)); });
      }
      if (message.action === 'pfImportStatement') {
        return reply(async () => {
          const filename = String(message.filename || '').split('/').pop();
          if (!/^[^/\\\x00-\x1f]{1,200}$/.test(filename)) throw new Error('The statement has no usable file name.');
          let bytes = message.data instanceof Uint8Array ? message.data : new Uint8Array(message.data || []);
          if (typeof message.url === 'string') {
            // Only Coinbase's report storage needs this; the page can't read that host.
            if (site !== 'coinbase' || new URL(message.url).origin !== FSD.amz.reportsOrigin) throw new Error('The statement is on an unexpected host.');
            const response = await root.fetch(message.url, { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' });
            if (!response.ok) throw Object.assign(new Error(`The statement could not be read (HTTP ${response.status}).`), { status: response.status });
            bytes = new Uint8Array(await response.arrayBuffer());
          }
          return imports.importStatement({ bytes, filename, title: String(message.title || filename), accountIds: ids(message.accountIds) });
        });
      }
      if (message.action === 'pfApprove') {
        return reply(() => imports.approve(String(message.id), message.choices && typeof message.choices === 'object' ? message.choices : {}));
      }
      return undefined;
    });
    browser.permissions.onRemoved?.addListener((removed) => {
      if (removed.origins?.includes(`${FSD.pfClient.ORIGIN}/*`)) disconnect();
    });
  }

  FSD.pfImports = { createPfImports, importReceipts, importGcxCash, siteOf, marketplaceOf, looksLikePdf };
  root.FinancialStatementDownloader = FSD;
  if (root.browser?.runtime) start();
})(globalThis);
