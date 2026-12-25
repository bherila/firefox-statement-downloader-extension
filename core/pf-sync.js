(function initializePfSync(root) {
  'use strict';

  const FSD = root.FinancialStatementDownloader || {};
  const MAX_DOCUMENTS = 1000;
  // Continue an account's history; older statements are the owner's choice.
  const CONTINUES = ['gap', 'newer'];

  async function ask(action, extra = {}) {
    const result = await root.browser.runtime.sendMessage({ action, ...extra });
    if (!result || !result.ok) {
      throw Object.assign(new Error(result?.error || 'The extension background is unavailable.'), { signIn: result?.signIn === true, status: result?.status });
    }
    return result;
  }

  /**
   * Asks pf which of the statements this site offers it does not have.
   *
   * @param {any} listing what the provider's `statementImport.list` returned
   * @param {Set<string>} [skipped] refs of accounts the owner said are not in pf
   */
  async function compare(listing, skipped = new Set()) {
    const labels = new Map(listing.accounts.map((account) => [account.ref, account]));
    const offered = listing.documents.map((entry) => ({ ...entry, accounts: entry.accounts.filter((ref) => labels.has(ref) && !skipped.has(ref)) }))
      .filter((entry) => entry.accounts.length && /^\d{4}-\d{2}-\d{2}$/.test(entry.periodEnd));
    const missing = [];
    const optional = [];
    const unmatched = new Map();
    let covered = 0;
    for (let start = 0; start < offered.length; start += MAX_DOCUMENTS) {
      const batch = offered.slice(start, start + MAX_DOCUMENTS);
      const used = new Set(batch.flatMap((entry) => entry.accounts));
      const { result } = await ask('pfCompare', {
        accounts: listing.accounts.filter((account) => used.has(account.ref))
          .map(({ ref, siteAccount, number }) => ({ ref, site_account: siteAccount, ...(number ? { number } : {}) })),
        documents: batch.map((entry, index) => ({ ref: String(index), period_end: entry.periodEnd, accounts: entry.accounts })),
      });
      // An account only a combined statement names has nothing of its own to match.
      const named = new Set(batch.filter((entry) => entry.accounts.length === 1).map((entry) => entry.accounts[0]));
      for (const account of result.accounts) {
        if (account.status === 'unmatched' && named.has(account.ref)) {
          unmatched.set(account.ref, { ...labels.get(account.ref), candidates: (account.candidates || []).map((candidate) => candidate.acct_id) });
        }
      }
      for (const answer of result.documents) {
        const entry = batch[Number(answer.ref)];
        if (answer.status === 'covered') covered += 1;
        if (answer.status !== 'missing' || !entry) continue;
        const found = { document: entry.document, periodEnd: entry.periodEnd, accountIds: answer.account_ids || [], reason: answer.reason };
        if (CONTINUES.includes(answer.reason)) missing.push(found);
        // A site that makes statements on request offers months that never existed.
        else if (!listing.onRequest) optional.push(found);
      }
    }
    const oldestFirst = (a, b) => a.periodEnd.localeCompare(b.periodEnd);
    return { missing: missing.sort(oldestFirst), optional: optional.sort(oldestFirst), unmatched: [...unmatched.values()], covered, offered: offered.length };
  }

  /** The bytes of one statement, or the address of a report only the background may read. */
  async function fetchStatement(provider, document, report, controller) {
    const outcome = await provider.downloadDocument(document, report, controller);
    const url = typeof outcome === 'string' ? outcome : outcome?.url;
    if (outcome?.data) return provider.statementImport.prepare ? provider.statementImport.prepare(outcome) : { data: outcome.data, filename: outcome.filename };
    if (typeof url !== 'string' || !url) throw new Error('The site returned no statement.');
    if (new URL(url).origin !== root.location.origin) return { url };
    const response = await root.fetch(url, { credentials: 'include' });
    if (!response.ok) {
      throw Object.assign(new Error(`The statement could not be read (HTTP ${response.status}).`), {
        status: response.status, sessionExpired: response.status === 401 || response.status === 403 });
    }
    return { data: new Uint8Array(await response.arrayBuffer()) };
  }

  /**
   * Gets statements one at a time, at a pace a person could keep, and hands each to pf.
   *
   * @param {{provider: any, entries: any[], report: (event: any) => void, controller: any, onResult: (result: any) => void, sleep?: (ms: number) => Promise<unknown>, random?: () => number}} input
   */
  async function importStatements({ provider, entries, report, controller, onResult, sleep = FSD.sleep, random = Math.random }) {
    const counts = { imported: 0, already: 0, queued: 0, waiting: 0, failed: 0, stopped: false };
    const { delayMs = 1500 } = provider.statementImport;
    let failuresInARow = 0;
    for (let index = 0; index < entries.length; index += 1) {
      if (FSD.isStopped(controller)) break;
      const { document, accountIds } = entries[index];
      report(`Statement ${index + 1} of ${entries.length}: getting ${document.title}…`);
      try {
        const file = await fetchStatement(provider, document, report, controller);
        if (FSD.isStopped(controller)) break;
        const { ok, ...result } = await ask('pfImportStatement', { title: document.title, accountIds, ...file, filename: file.filename || document.filename });
        void ok;
        if (result.outcome === 'waiting') result.item.account = document.account;
        counts[result.outcome === 'already_queued' ? 'queued' : result.outcome] += 1;
        onResult({ title: document.title, ...result });
        failuresInARow = 0;
      } catch (error) {
        if (error.stopped || FSD.isStopped(controller)) break;
        counts.failed += 1;
        failuresInARow += 1;
        onResult({ title: document.title, outcome: 'failed', error: error.message || String(error) });
        // A refusal or a lapsed session is an answer. Asking again would only add traffic.
        if (error.blocked || error.sessionExpired || error.signIn || error.status === 429 || failuresInARow >= 3) {
          report({ level: 'error', message: `Stopped: ${error.message || error}` });
          counts.stopped = true;
          return counts;
        }
      }
      if (index < entries.length - 1) {
        await Promise.race([sleep(Math.round(delayMs * (0.7 + random() * 0.6))), FSD.waitForStop(controller)]);
      }
    }
    counts.stopped = FSD.isStopped(controller);
    return counts;
  }

  FSD.pfSync = { ask, compare, fetchStatement, importStatements };
  root.FinancialStatementDownloader = FSD;
})(globalThis);
