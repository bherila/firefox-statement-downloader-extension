(function initializePfReceipts(root) {
  'use strict';

  const FSD = root.FinancialStatementDownloader || {};
  // pf issues at most ten upload tickets at a time.
  const BATCH = 10;
  const MAX_COMPARED = 500;

  /** One receipt as the file pf stores, which is also what Download saves. */
  function receiptFile(receipt, filename) {
    return { data: new TextEncoder().encode(JSON.stringify(receipt)), contentType: 'application/json', filename };
  }

  /** The receipts pf doesn't have. One it could only read in part is fetched again. */
  async function missingReceipts(receipts) {
    const { ask } = FSD.pfSync;
    const missing = [];
    for (let start = 0; start < receipts.length; start += MAX_COMPARED) {
      const batch = receipts.slice(start, start + MAX_COMPARED);
      const { orders } = await ask('pfCompareReceipts', { orderIds: batch.map((receipt) => receipt.orderId) });
      const held = new Set(orders.filter((order) => order.status === 'held').map((order) => order.order_id));
      missing.push(...batch.filter((receipt) => !held.has(receipt.orderId)));
    }
    return missing;
  }

  /**
   * Reads receipts one at a time, at a pace a person could keep, and sends them to pf in small batches.
   *
   * @param {{provider: any, entries: any[], report: (event: any) => void, controller: any, onFailed: (title: string, error: string) => void, sleep?: (ms: number) => Promise<unknown>, random?: () => number}} input
   */
  async function importReceipts({ provider, entries, report, controller, onFailed, sleep = FSD.sleep, random = Math.random }) {
    const counts = { sent: 0, already: 0, partial: 0, failed: 0, stopped: false };
    const { delayMs = 1500 } = provider.receiptImport;
    let ready = [];
    let failuresInARow = 0;
    const send = async () => {
      if (!ready.length) return;
      const batch = ready;
      ready = [];
      report(`Sending ${batch.length} to pf…`);
      const { duplicates } = await FSD.pfSync.ask('pfImportReceipts', { receipts: batch });
      counts.sent += batch.length - duplicates;
      counts.already += duplicates;
      counts.partial += batch.filter((receipt) => receipt.warnings.length).length;
    };
    for (let index = 0; index < entries.length && !FSD.isStopped(controller); index += 1) {
      const { title, entry } = entries[index];
      report(`Receipt ${index + 1} of ${entries.length}: ${title}`);
      try {
        ready.push(await provider.receiptImport.fetch(entry, report, controller));
        failuresInARow = 0;
      } catch (error) {
        if (error.stopped || FSD.isStopped(controller)) break;
        counts.failed += 1;
        failuresInARow += 1;
        onFailed(title, error.message || String(error));
        // A refusal or a lapsed session is an answer. Asking again would only add traffic.
        if (error.blocked || error.sessionExpired || error.status === 429 || failuresInARow >= 3) {
          report({ level: 'error', message: `Stopped: ${error.message || error}` });
          counts.stopped = true;
          break;
        }
      }
      if (ready.length >= BATCH) await send();
      if (index < entries.length - 1) {
        await Promise.race([sleep(Math.round(delayMs * (0.7 + random() * 0.6))), FSD.waitForStop(controller)]);
      }
    }
    counts.stopped = counts.stopped || FSD.isStopped(controller);
    // What was already read is sent even after a stop, so it isn't asked for again.
    await send();
    return counts;
  }

  /**
   * "Get missing receipts" in the provider's drawer.
   *
   * @param {{container: Element, provider: any, report: (event: any) => void, acquire: () => any, release: () => void}} input
   */
  function mountPfReceipts({ container, provider, report, acquire, release }) {
    const { ask } = FSD.pfSync;
    const { element, count } = FSD.pfPanelParts;
    const start = element('button', { type: 'button', className: 'primary', textContent: 'Get missing receipts' });
    const summary = element('p', { className: 'pf-summary' });
    summary.setAttribute('role', 'status');
    const next = element('p');
    const results = element('ul', { className: 'pf-results' });
    container.replaceChildren(element('h3', { textContent: 'Missing in pf' }),
      element('p', { textContent: `Finds the ${provider.label} receipts pf doesn’t have and stores them there. Your accounts don’t change.` }), start, summary, next, results);
    const run = FSD.pfPanelParts.createRunner({ container, summary, report, acquire, release });

    start.addEventListener('click', () => run(async (controller) => {
      results.replaceChildren();
      next.replaceChildren();
      summary.textContent = 'Connecting to pf…';
      if ((await ask('pfConnect')).needsAccess) {
        await ask('pfOpenSettings');
        summary.textContent = 'Connect to pf on the settings page that just opened, then come back and try again.';
        return;
      }
      summary.textContent = `Listing ${provider.label} receipts…`;
      const { receipts, left, leftReason } = await provider.receiptImport.list(report, controller);
      const missing = await missingReceipts(receipts);
      const leftOut = left ? ` ${left} left out: ${leftReason}.` : '';
      if (!missing.length) {
        summary.textContent = `pf has all ${count(receipts.length, 'receipt')}.${leftOut}`;
        report(summary.textContent);
        return;
      }
      summary.textContent = `Getting ${count(missing.length, 'missing receipt')}…`;
      const counts = await importReceipts({ provider, entries: missing, report, controller, onFailed(title, error) {
        const row = element('li', { textContent: `${title}: Failed (${error})` });
        row.dataset.outcome = 'failed';
        results.append(row);
      } });
      const parts = [[counts.sent, 'sent to pf'], [counts.already, 'already there'], [counts.partial, 'incomplete, marked for a look in pf'], [counts.failed, 'failed']]
        .filter(([number]) => number).map(([number, label]) => `${number} ${label}`);
      summary.textContent = `${counts.stopped ? 'Stopped. ' : ''}${parts.join(', ') || 'Nothing was sent'}.${leftOut}`;
      report(summary.textContent);
      if (counts.sent) {
        next.append('Next, choose Match to charges on ',
          element('a', { href: 'https://pfifi.com/finance/receipts', target: '_blank', rel: 'noopener noreferrer', textContent: 'pf’s Receipts page' }), '.');
      }
    }));
    return { start };
  }

  Object.assign(FSD, { receiptFile, mountPfReceipts, pfReceipts: { missingReceipts, importReceipts } });
  root.FinancialStatementDownloader = FSD;
})(globalThis);
