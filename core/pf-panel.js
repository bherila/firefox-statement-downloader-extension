(function initializePfPanel(root) {
  'use strict';

  const FSD = root.FinancialStatementDownloader || {};
  const OUTCOMES = {
    imported: 'Imported',
    already: 'Already in pf',
    queued: 'Sent to pf’s import queue for review',
    already_queued: 'Already in pf’s import queue',
    waiting: 'Needs your review',
    failed: 'Failed',
  };
  const NOT_IN_PF = 'none';

  const count = (number, noun) => `${number} ${noun}${number === 1 ? '' : 's'}`;

  function element(tag, properties = {}, ...children) {
    const node = Object.assign(root.document.createElement(tag), properties);
    node.append(...children);
    return node;
  }

  /** Runs one operation at a time in the drawer, and says how it ended. */
  function createRunner({ container, summary, report, acquire, release }) {
    function setBusy(busy) {
      container.querySelectorAll('button, select').forEach((control) => { /** @type {any} */ (control).disabled = busy; });
    }

    return async function run(operation) {
      const controller = acquire();
      if (!controller) {
        summary.textContent = 'Wait for the current run to finish, or stop it.';
        return;
      }
      setBusy(true);
      try {
        await operation(controller);
      } catch (error) {
        const stopped = error.stopped || FSD.isStopped(controller);
        summary.textContent = stopped ? 'Stopped.' : error.message || String(error);
        report(stopped ? 'Stopped.' : { level: 'error', message: `ERROR: ${error.message || error}` });
      } finally {
        release();
        setBusy(false);
      }
    };
  }

  /**
   * "Get missing statements" in the provider's drawer.
   *
   * @param {{container: Element, provider: any, report: (event: any) => void, acquire: () => any, release: () => void}} input
   *   `acquire` returns a stop controller, or null while another run uses the drawer.
   */
  function mountPfPanel({ container, provider, report, acquire, release }) {
    const { ask, compare, importStatements } = FSD.pfSync;
    // Accounts the owner said are not in pf, until the page is reloaded.
    const skipped = new Set();
    let accountNames = [];
    let optional = [];

    const start = element('button', { type: 'button', className: 'primary', textContent: 'Get missing statements' });
    const summary = element('p', { className: 'pf-summary' });
    summary.setAttribute('role', 'status');
    const matching = element('div', { className: 'pf-matching' });
    const older = element('div', { className: 'pf-older' });
    const review = element('div', { className: 'pf-review' });
    const cards = new Map();
    function reviewGroup(label) {
      const group = element('div', { className: 'pf-group' });
      review.append(group);
      return { label, group };
    }
    const ready = reviewGroup('Review now');
    const warned = reviewGroup('Account warnings');
    const blocked = reviewGroup('Cannot import');
    const groups = [ready, warned, blocked];

    function updateHeadings() {
      let total = 0;
      for (const { label, group } of groups) {
        const size = group.querySelectorAll('.pf-card').length;
        total += size;
        const heading = group.querySelector('h4');
        if (!size) heading?.remove();
        else {
          const title = `${label} (${size})`;
          if (heading) heading.textContent = title;
          else group.prepend(element('h4', { textContent: title }));
        }
      }
      review.hidden = total === 0;
      return total;
    }
    updateHeadings();

    const results = element('ul', { className: 'pf-results' });
    container.replaceChildren(
      element('h3', { textContent: 'Missing in pf' }),
      element('p', { textContent: 'Finds the statements pf doesn’t have, and imports those it can check. The rest wait for you here.' }),
      start, summary, matching, review, older, results,
    );

    const run = createRunner({ container, summary, report, acquire, release });

    function accountPicker(label, selectedId, extra = []) {
      const select = element('select');
      select.append(element('option', { value: '', textContent: 'Choose an account…' }));
      for (const [value, text] of extra) select.append(element('option', { value, textContent: text }));
      for (const account of accountNames) {
        select.append(element('option', { value: String(account.id), textContent: account.closed ? `${account.name} (closed)` : account.name }));
      }
      const chosen = [...select.querySelectorAll('option')].find((option) => option.value === String(selectedId));
      if (chosen) {
        chosen.selected = true;
        chosen.setAttribute('selected', '');
      }
      return { select, row: element('label', {}, element('span', { textContent: label }), select) };
    }

    async function loadAccounts() {
      if (!accountNames.length) accountNames = (await ask('pfAccounts')).accounts;
    }

    function addResult({ title, outcome, error }) {
      const row = element('li', { textContent: `${title}: ${OUTCOMES[outcome] || outcome}${error ? ` (${error})` : ''}` });
      row.dataset.outcome = outcome;
      // Pending items already have a card. A second status would go stale after approval.
      if (outcome !== 'waiting') results.append(row);
      report(outcome === 'failed' ? { level: 'error', message: row.textContent } : row.textContent);
    }

    const money = (value) => (Number.isFinite(value)
      ? value.toLocaleString('en-US', { style: 'currency', currency: 'USD' }) : 'not shown');

    function addReview(item) {
      const pickers = new Map();
      const title = item.account ? `${item.account} · ${item.title}` : item.title;
      const card = element('section', { className: 'pf-card' }, element('h5', { textContent: title }));
      card.dataset.id = item.id;
      if (item.period.from && item.period.to) card.append(element('p', { textContent: `${item.period.from} to ${item.period.to}` }));
      for (const block of item.accounts) {
        const name = block.last4 ? `${block.name} (…${block.last4})` : block.name;
        const facts = `Opening ${money(block.opening)}, closing ${money(block.closing)}, ${block.added === null ? 'transactions not counted' : `${count(block.added, 'new transaction')}`}`;
        if (block.settled) card.append(element('p', { textContent: `${name}: ${facts}` }));
        else {
          const { select, row } = accountPicker(`${name} is`, block.accountId ?? (block.candidates.length === 1 ? block.candidates[0] : ''));
          pickers.set(block.block, select);
          card.append(row, element('p', { textContent: facts }));
        }
      }
      if (item.totalsAgree !== true) card.append(element('p', { className: 'pf-warning', textContent: 'The totals printed on the statement were not confirmed.' }));
      for (const warning of item.warnings) card.append(element('p', { className: 'pf-warning', textContent: warning.message }));
      // Without a choice to make, a statement pf refuses can't be fixed here.
      const actionable = item.ready || pickers.size > 0;
      if (actionable) {
        const approve = element('button', { type: 'button', textContent: pickers.size ? 'Save accounts and import' : 'Import anyway' });
        approve.setAttribute('aria-label', `${approve.textContent} — ${title}`);
        approve.addEventListener('click', () => run(async () => {
          const choices = {};
          for (const [block, select] of pickers) {
            if (!select.value) throw new Error('Choose a pf account for every account in this statement.');
            choices[block] = Number(select.value);
          }
          const result = await ask('pfApprove', { id: item.id, choices });
          for (const one of [{ ...result, id: item.id, title: item.title }, ...result.others]) {
            // A shared account choice may refresh files with different site labels.
            const previous = cards.get(one.id);
            previous?.card.remove();
            cards.delete(one.id);
            if (one.outcome === 'waiting') addReview({ account: previous?.account, ...one.item });
            else addResult(one);
          }
          const remaining = updateHeadings();
          summary.textContent = remaining ? `${count(remaining, 'statement')} left to review.` : 'Nothing left to review.';
        }));
        card.append(approve);
      } else {
        card.append(element('p', { textContent: 'pf can’t import this one as it is. It stays missing.' }));
      }
      const destination = !actionable ? blocked : item.accountWarning ? warned : ready;
      cards.set(item.id, { card, account: item.account });
      destination.group.append(card);
      updateHeadings();
    }

    async function getStatements(entries, controller) {
      const counts = await importStatements({ provider, entries, report, controller, onResult(result) {
        addResult(result);
        if (result.outcome === 'waiting') addReview(result.item);
      } });
      const parts = [[counts.imported, 'imported'], [counts.already, 'already in pf'], [counts.queued, 'sent to the import queue'],
        [counts.waiting, 'waiting for your review'], [counts.failed, 'failed']].filter(([number]) => number);
      summary.textContent = `${counts.stopped ? 'Stopped. ' : ''}${parts.map(([number, text]) => `${number} ${text}`).join(', ') || 'Nothing was imported'}.`;
      if (counts.waiting) await loadAccounts().catch(() => {});
    }

    function showOlder() {
      older.replaceChildren();
      if (!optional.length) return;
      const button = element('button', { type: 'button', textContent: `Get ${count(optional.length, 'more statement')}` });
      button.addEventListener('click', () => run(async (controller) => {
        const entries = optional;
        await loadAccounts();
        await getStatements(entries, controller);
        optional = [];
        older.replaceChildren();
      }));
      older.append(element('p', { textContent: `The site also has ${count(optional.length, 'statement')} from before pf’s history of these accounts starts (${optional[0].periodEnd} to ${optional[optional.length - 1].periodEnd}).` }), button);
    }

    function askForMatches(unmatched, again) {
      const pickers = unmatched.map((account) => {
        const { select, row } = accountPicker(account.label, account.candidates.length === 1 ? account.candidates[0] : '',
          [[NOT_IN_PF, 'Not in pf (skip for now)']]);
        return { account, select, row };
      });
      const save = element('button', { type: 'button', textContent: 'Save and continue' });
      save.addEventListener('click', () => run(async (controller) => {
        if (pickers.some(({ select }) => !select.value)) throw new Error('Choose an account, or “Not in pf”, for each one.');
        for (const { account, select } of pickers) {
          if (select.value === NOT_IN_PF) skipped.add(account.ref);
          else await ask('pfLinkSiteAccount', { siteAccount: account.siteAccount, accountId: Number(select.value) });
        }
        await again(controller);
      }));
      matching.replaceChildren(element('p', { textContent: 'Which pf accounts are these? pf remembers your answer.' }), ...pickers.map(({ row }) => row), save);
      summary.textContent = `${count(unmatched.length, 'account')} to match first.`;
    }

    async function find(listing, controller) {
      matching.replaceChildren();
      older.replaceChildren();
      report('Asking pf which statements it doesn’t have…');
      const found = await compare(listing, skipped);
      if (FSD.isStopped(controller)) throw Object.assign(new Error('Stopped.'), { stopped: true });
      if (found.unmatched.length) {
        await loadAccounts();
        if (!accountNames.length) {
          summary.textContent = 'No accounts to match. Check which pf account you connected, then add your financial accounts in pf and try again.';
          return;
        }
        askForMatches(found.unmatched, (next) => find(listing, next));
        return;
      }
      optional = found.optional;
      if (found.missing.length) {
        summary.textContent = `Getting ${count(found.missing.length, 'missing statement')}…`;
        await loadAccounts();
        await getStatements(found.missing, controller);
      } else {
        summary.textContent = listing.onRequest && !found.covered
          ? 'pf has no regular statements for this account to continue from. Import a few first.'
          : `pf has every statement since its history of these accounts starts (${count(found.covered, 'statement')}).`;
        report(summary.textContent);
      }
      showOlder();
    }

    start.addEventListener('click', () => run(async (controller) => {
      results.replaceChildren();
      cards.clear();
      for (const { group } of groups) group.replaceChildren();
      updateHeadings();
      accountNames = [];
      summary.textContent = 'Connecting to pf…';
      const connection = await ask('pfConnect');
      if (connection.needsAccess) {
        await ask('pfOpenSettings');
        summary.textContent = 'Connect to pf on the settings page that just opened, then come back and try again.';
        return;
      }
      summary.textContent = 'Listing the site’s statements…';
      const listing = await provider.statementImport.list(report, controller);
      await find(listing, controller);
    }));

    return { start };
  }

  FSD.mountPfPanel = mountPfPanel;
  FSD.pfPanelParts = { element, count, createRunner };
  root.FinancialStatementDownloader = FSD;
})(globalThis);
