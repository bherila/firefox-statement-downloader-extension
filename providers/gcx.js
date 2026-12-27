(function registerGcxProvider(root) {
  'use strict';

  const app = root.FinancialStatementDownloader = root.FinancialStatementDownloader || {};
  app.providers = app.providers || {};
  const PAGE = 'https://gcx.app/my_orders';
  const ORDER_ID = /^[A-Z0-9]{10}(?:[A-Z0-9]{5})?$/;
  const text = (node) => (node?.textContent || '').trim().replace(/\s+/g, ' ');
  const unreadable = () => new Error('GCX order history changed or is incomplete. Check My Orders before trying again.');

  function cents(value) {
    const parts = /^\$(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})$/.exec(value);
    if (!parts) return null;
    const amount = Number(parts[1].replaceAll(',', '') + parts[2]);
    return Number.isSafeInteger(amount) ? amount : null;
  }

  function date(value) {
    const match = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(value);
    if (!match) return null;
    const iso = `${match[3].padStart(4, '20')}-${match[1].padStart(2, '0')}-${match[2].padStart(2, '0')}`;
    const parsed = new Date(iso);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(iso) ? iso : null;
  }

  function item(card, heading) {
    const merchant = text(heading);
    if (!merchant || merchant.length > 150 || /[<>]|https?:|[A-Z\d]{12,}/.test(merchant)) throw unreadable();
    let face = null;
    let saved = null;
    let earned = null;
    let balance = null;
    let asOf = null;
    for (const row of card.querySelectorAll('.cardDetails__savings .cardDetails__row')) {
      const amount = cents(text(row.querySelector('.right')));
      if (/^Card Value:/i.test(text(row))) face = amount;
      if (/^You Saved:/i.test(text(row))) {
        if (amount === null || saved !== null) throw unreadable();
        saved = amount;
      }
      if (/^You Earned:/i.test(text(row))) {
        if (amount === null || earned !== null) throw unreadable();
        earned = amount;
      }
      const when = /^Balance as of\s*([\d/]+):/i.exec(text(row));
      if (when && amount !== null && date(when[1])) {
        balance = amount;
        asOf = date(when[1]);
      }
    }
    // Earned rewards are separate from the price paid. Keep any checkout adjustment at order level.
    if (saved === null && earned !== null) saved = 0;
    if (!face || saved === null || saved > face) throw unreadable();
    // Only an already masked suffix. Never trim an unmasked value into a suffix.
    const masked = /^X{4,}([A-Za-z0-9]{4})$/.exec(text(card.querySelector('.line-item-account-number')));
    const ending = masked && masked[1] !== 'XXXX' ? masked[1] : null;
    return { title: `${merchant} gift card`, detail: null, quantity: 1, quantity_unit: 'each',
      unit_price_cents: face - saved, line_total_cents: face - saved, face_value_cents: face,
      balance_cents: balance, balance_date: asOf, ending_in: ending };
  }

  function readOrder(order, links) {
    const delivery = /^(?:(\d+) Item\(s\) )?Delivered Digitally$/i.exec(text(order.querySelector('section.delivered')));
    if (!delivery) return null;
    const rows = [...order.querySelectorAll('.orderSummary__row')];
    const value = (label) => text(rows.find((row) => text(row.querySelector('.orderSummary__feature')) === label)?.querySelector('.orderSummary__value'));
    const id = value('ORDER NUMBER:');
    const ordered = date(value('ORDER DATE:'));
    const [count, price] = order.querySelectorAll('.orderSummary__countTotal .orderSummary__value strong');
    const total = cents(text(price));
    const href = order.querySelector('.orderSummary__number a')?.getAttribute('href');
    if (!ordered || total === null || !ORDER_ID.test(id) || href !== `/my_orders/${id}`) throw unreadable();
    const cards = order.querySelectorAll('.orderDetails .cardDetails');
    const headings = order.querySelectorAll('.orderDetails .orderDetails__heading');
    if (!cards.length || cards.length !== Number(text(count)) || headings.length !== cards.length || cards.length > 500) throw unreadable();
    if (delivery[1] !== undefined && Number(delivery[1]) !== cards.length) throw unreadable();
    const items = [...cards].map((card, index) => item(card, headings[index]));
    const subtotal = items.reduce((sum, card) => sum + card.line_total_cents, 0);
    const charges = [{ label: 'Gift cards', amount_cents: subtotal }];
    // The list prints the total but does not break out every fee or credit.
    if (subtotal !== total) charges.push({ label: 'Other checkout charges or credits', amount_cents: total - subtotal });
    return { schema: 'gcx.receipt.v1', marketplace: 'gcx.app', currency: 'USD', order_id: id,
      source_url: links ? `${PAGE}/${id}` : PAGE, store_name: null, order_date_text: ordered,
      status_text: 'Delivered Digitally', delivery_date_text: null, items, charges, payments: [], total_cents: total, warnings: [] };
  }

  async function list(report, controller, links) {
    const receipts = [];
    const seen = new Set();
    let left = 0;
    let pages = 1;
    for (let page = 1; page <= pages; page++) {
      if (page > 1) await Promise.race([app.sleep(1600 + Math.random() * 800), app.waitForStop(controller)]);
      if (app.isStopped(controller)) throw Object.assign(new Error('Stopped.'), { stopped: true });
      report(`Reading GCX order history, page ${page}…`);
      const response = await root.fetch(page === 1 ? PAGE : `${PAGE}?page=${page}`,
        { credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store' });
      if (!response.ok) throw new Error(`GCX returned HTTP ${response.status}. Stopped reading orders.`);
      // Inert contents only. No scripts, images, order details or reveal requests.
      const template = root.document.createElement('template');
      template.innerHTML = await response.text();
      const orders = template.content.querySelectorAll('article.singleOrder');
      if (!orders.length) throw unreadable();
      for (const anchor of template.content.querySelectorAll('a[href]')) {
        const link = /^\/my_orders\?page=(\d+)$/.exec(anchor.getAttribute('href'));
        if (link) pages = Math.max(pages, Number(link[1]));
      }
      if (pages > 200) throw unreadable();
      for (const order of orders) {
        const entry = readOrder(order, links);
        if (!entry) { left++; continue; }
        if (seen.has(entry.order_id)) throw unreadable();
        seen.add(entry.order_id);
        receipts.push({ orderId: entry.order_id, title: `GCX order ${entry.order_id}, ${entry.order_date_text}`, entry });
      }
    }
    return { receipts, left, leftReason: 'delivery not confirmed' };
  }

  let includeLinks;
  /** @type {FsdProvider} */
  const provider = {
    id: 'gcx', label: 'GCX',
    isSupportedPage: () => Boolean(root.location) && `${root.location.origin}${root.location.pathname}`.replace(/\/$/, '') === PAGE,
    findMountPoint: () => root.document.querySelector('h1'),
    renderControls(container) {
      includeLinks = Object.assign(root.document.createElement('input'), { type: 'checkbox', checked: false });
      const label = root.document.createElement('label');
      label.append(includeLinks, ' Include signed-in order links on new receipts');
      const help = root.document.createElement('p');
      help.textContent = 'Delivered cards only. Includes up to four visible characters and the dated balance shown by GCX. It may be out of date. No codes or PINs.';
      container.replaceChildren(help, label);
    },
    async readOptions() { return { links: Boolean(includeLinks?.checked) }; },
    async discoverDocuments(options, report, controller) {
      const { receipts } = await list(report, controller, options?.links === true);
      return receipts.map(({ orderId, title, entry }) => app.normalizeDocument('gcx', { id: orderId, title, category: 'Receipts',
        date: entry.order_date_text, filename: `GCX/${entry.order_date_text} GCX ${orderId}.json`, metadata: { entry } }));
    },
    async downloadDocument(document) { return app.receiptFile(document.metadata.entry, document.filename); },
    receiptImport: {
      list: (report, controller) => list(report, controller, Boolean(includeLinks?.checked)),
      fetch: async (entry) => entry,
      delayMs: 0,
    },
    helpers: { readOrder, cents, date },
  };
  app.providers.gcx = provider;
  const CASH = 'https://gcx.app/my_raise_cash';

  function cashSnapshot(doc) {
    const links = [...doc.querySelectorAll('a[href]')].filter((a) => [CASH, '/my_raise_cash'].includes(a.getAttribute('href')));
    const balances = new Set(links.map((a) => cents(text(a))).filter((value) => value !== null));
    const cells = (row) => [...(row?.querySelectorAll('th, td') || [])].map(text);
    const table = [...doc.querySelectorAll('table')].find((node) =>
      cells(node.querySelector('tr')).join('|').toUpperCase() === 'DATE|ORDER NUMBER|DESCRIPTION|EXPIRATION DATE|GCX CASH');
    const failed = () => new Error('Could not read the visible GCX Cash balance and activity.');
    if (balances.size !== 1 || !table) throw failed();
    const activities = [];
    for (const row of [...table.querySelectorAll('tr')].slice(1)) {
      const fields = cells(row);
      const [when, reference, description, expiration, amount] = fields;
      const dated = date(when);
      const order = ORDER_ID.test(reference) ? reference : null;
      const expires = date(expiration);
      const value = cents((amount || '').replace(/^[-+]\s*/, ''));
      if (fields.length !== 5 || !dated || value === null || (!expires && !/^(?:-|—|N\/A)?$/i.test(expiration))) throw failed();
      // Keep only an activity category, never a free-form description or a link.
      const type = /refund/i.test(description) ? 'refund' : /redeem|used/i.test(description) ? 'redemption'
        : /earn|reward|bonus/i.test(description) ? 'load' : /adjust/i.test(description) ? 'adjustment' : 'unknown';
      activities.push({ date_text: dated, activity_type: type, amount_cents: amount.startsWith('-') ? -value : value,
        balance_after_cents: null, order_ids: order ? [order] : [], expires_on: expires });
    }
    return { schema: 'gcx.cash.v1', marketplace: 'gcx.app', currency: 'USD', source_url: CASH, balance_cents: [...balances][0],
      activities, has_previous_page: Boolean(doc.querySelector('a[rel="prev"]')), has_next_page: Boolean(doc.querySelector('a[rel="next"]')),
      coverage: 'visible_page', warnings: [] };
  }

  /** @type {FsdProvider} */
  const cash = {
    id: 'gcx-cash', label: 'GCX Cash',
    isSupportedPage: () => Boolean(root.location) && `${root.location.origin}${root.location.pathname}`.replace(/\/$/, '') === CASH,
    findMountPoint: () => root.document.querySelector('h1'),
    renderControls(container) {
      const { element } = app.pfPanelParts;
      const save = element('button', { type: 'button', textContent: 'Send this balance page to pf' });
      const status = element('p');
      status.setAttribute('role', 'status');
      container.replaceChildren(element('p', { textContent: 'Only the GCX Cash balance and activity on this page. No gift card codes or ledger changes.' }), save, status);
      save.addEventListener('click', async () => {
        save.disabled = true;
        status.textContent = 'Checking this page…';
        try {
          const snapshot = cashSnapshot(root.document);
          const { ask } = app.pfSync;
          if ((await ask('pfConnect')).needsAccess) {
            await ask('pfOpenSettings');
            status.textContent = 'Connect to pf in settings, then try again.';
            return;
          }
          const result = await ask('pfImportGcxCash', { snapshot });
          status.textContent = result.duplicate ? 'pf already has this page.' : `Sent the balance and ${snapshot.activities.length} activity rows to pf.`;
        } catch (error) {
          status.textContent = error.message || 'Could not send this page.';
        } finally {
          save.disabled = false;
        }
      });
    },
    async readOptions() { return {}; },
    async discoverDocuments() {
      const snapshot = cashSnapshot(root.document);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      return [app.normalizeDocument('gcx-cash', { id: stamp, title: 'GCX Cash balance and activity', category: 'gift-card-balance',
        date: stamp.slice(0, 10), filename: `GCX/${stamp} GCX Cash.json`, metadata: { snapshot } })];
    },
    async downloadDocument(document) { return app.receiptFile(document.metadata.snapshot, document.filename); },
    helpers: { cashSnapshot },
  };
  app.providers.gcxCash = cash;
})(globalThis);
