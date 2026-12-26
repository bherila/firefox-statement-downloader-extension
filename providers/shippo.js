(function registerShippoProvider(root) {
  'use strict';

  const app = root.FinancialStatementDownloader = root.FinancialStatementDownloader || {};
  app.providers = app.providers || {};

  const PROVIDER_ID = 'shippo';
  const PAGE = 'https://apps.goshippo.com/settings/account/billing';
  const MAX_PAGES = 200;
  const DELAY_MS = 1500;
  const MAX_ITEMS = 500;

  function stopIfAsked(controller) {
    if (app.isStopped(controller)) throw Object.assign(new Error('Stopped.'), { stopped: true });
  }

  let nextRequestAt = 0;
  /** Spaces every request to Shippo, whichever part of the run makes it. */
  async function pace(controller) {
    stopIfAsked(controller);
    const wait = nextRequestAt - Date.now();
    if (wait > 0) await Promise.race([app.sleep(wait), app.waitForStop(controller)]);
    stopIfAsked(controller);
    nextRequestAt = Date.now() + Math.round(DELAY_MS * (0.7 + Math.random() * 0.6));
  }

  /** The background holds Shippo's access token and makes the request; the page only gets the answer. */
  async function get(path, controller) {
    await pace(controller);
    const answer = await root.browser.runtime.sendMessage({ action: 'shippoGet', path });
    if (!answer?.ok) {
      const part = path.includes('/items') ? 'items' : path.includes('/adjustments') ? 'adjustments' : path.includes('/?') ? 'list' : 'details';
      throw Object.assign(new Error(`Invoice ${part}: ${answer?.error || 'The extension background is unavailable.'}`),
        { status: answer?.status, sessionExpired: answer?.status === 401, blocked: answer?.status === 400 || answer?.status === 403 || answer?.status === 429 });
    }
    return answer.body;
  }

  /** Every row of a paged list. A list that stops short of its own count is an error, not a shorter list. */
  async function getAll(pathFor, controller) {
    const rows = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const body = await get(pathFor(page), controller);
      if (!Array.isArray(body?.results)) throw new Error('Shippo returned an answer this extension can’t read.');
      rows.push(...body.results);
      if (!body.next) {
        if (Number.isSafeInteger(body.count) && rows.length !== body.count) throw new Error(`Shippo listed ${rows.length} of ${body.count} rows.`);
        return rows;
      }
    }
    throw new Error('Shippo returned too many pages.');
  }

  const listInvoices = (controller) => getAll((page) => `/v1/invoices/?page=${page}&results=25`, controller);

  function cents(value) {
    if (value === null || value === undefined || value === '') return null;
    const amount = Math.round(Number(value) * 100);
    return Number.isSafeInteger(amount) ? amount : null;
  }

  const text = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');
  const isPaid = (invoice) => invoice.status === 'PAID';
  const isReadable = (invoice) => /^[a-f0-9]{16,64}$/.test(String(invoice?.object_id)) && /^\d{1,20}$/.test(String(invoice?.number))
    && /^\d{4}-\d{2}-\d{2}/.test(String(invoice?.invoice_display_date));

  function toReceipt(invoice, lines, adjustments) {
    const warnings = [];
    if (invoice.total_currency !== 'USD') throw new Error('Only US dollar invoices are supported.');
    const items = [];
    let labels = 0;
    let other = 0;
    let negativeOther = 0;
    for (const line of lines) {
      const amount = cents(line.amount);
      if (amount === null) {
        warnings.push('unparsed_items');
        continue;
      }
      const isLabel = line.invoice_item_type === 'LABEL_PAYMENT';
      if (isLabel) labels += amount;
      else {
        other += amount;
        if (amount < 0) negativeOther += amount;
      }
      const service = [text(line.provider_name, 100), text(line.servicelevel_name, 200)].filter(Boolean).join(' ');
      const tracking = text(line.tracking_number, 100);
      items.push({ title: service ? `${service}${isLabel ? ' label' : ''}` : text(line.description, 300) || 'Shippo charge',
        detail: tracking ? `Tracking ${tracking}` : null, quantity: 1, quantity_unit: 'each', unit_price_cents: amount, line_total_cents: amount });
    }
    const total = cents(invoice.total_amount);
    const gross = cents(invoice.charge_total);
    const credit = cents(invoice.credit_applied_total);
    const adjustmentTotal = cents(invoice.total_adjustment_amount ?? 0);
    const tax = cents(invoice.tax ?? 0);
    // A credit can also appear among the items. Keep the item detail, but count
    // it only under Credit applied when both invoice totals confirm the overlap.
    if (!warnings.length && credit !== null && credit < 0 && negativeOther === credit
      && gross !== null && labels + other === gross + credit
      && adjustmentTotal !== null && tax !== null && gross + credit + adjustmentTotal + tax === total) {
      other -= credit;
    }
    const charges = [];
    if (labels) charges.push({ label: 'Shipping labels', amount_cents: labels });
    if (other) charges.push({ label: 'Other charges', amount_cents: other });
    for (const [label, amount] of [['Adjustments', adjustmentTotal], ['Credit applied', credit], ['Tax', tax]]) {
      if (amount) charges.push({ label, amount_cents: amount });
    }
    for (const adjustment of adjustments) {
      const amount = cents(adjustment.amount);
      if (amount !== null) items.push({ title: text(adjustment.description, 300) || 'Label adjustment', detail: text(adjustment.tracking_number, 100) ? `Tracking ${text(adjustment.tracking_number, 100)}` : null,
        quantity: 1, quantity_unit: 'each', unit_price_cents: amount, line_total_cents: amount });
    }
    if (total === null) warnings.push('order_total_missing');
    else if (charges.reduce((sum, charge) => sum + charge.amount_cents, 0) !== total) warnings.push('charges_total_mismatch');
    if (!items.length || items.length > MAX_ITEMS) warnings.push('unparsed_items');
    return {
      schema: 'shippo.invoice.v1', marketplace: 'goshippo.com', currency: 'USD', order_id: String(invoice.number), source_url: PAGE,
      store_name: null, order_date_text: invoice.invoice_display_date.slice(0, 10), status_text: text(invoice.status, 100) || null, delivery_date_text: null,
      items: items.slice(0, MAX_ITEMS), charges,
      payments: (invoice.payment_details || []).map((payment) => ({ method: 'Card', last4: /^\d{4}$/.test(String(payment?.last_four)) ? String(payment.last_four) : null,
        amount_cents: cents(payment?.amount) })).filter((payment) => payment.amount_cents !== null).slice(0, 20),
      total_cents: total, warnings: [...new Set(warnings)],
    };
  }

  async function fetchReceipt(invoice, controller) {
    const path = `/v1/invoices/${invoice.object_id}`;
    const detail = await get(path, controller);
    // Follow the billing page's first requests. Adjustments use the service's default page size.
    const lines = await getAll((page) => `${path}/items?${page === 1 ? '' : `page=${page}&`}results=200`, controller);
    const adjustments = await getAll((page) => `${path}/adjustments${page === 1 ? '' : `?page=${page}`}`, controller);
    return toReceipt({ ...invoice, ...detail }, lines, adjustments);
  }

  function toDocument(invoice) {
    const date = invoice.invoice_display_date.slice(0, 10);
    return app.normalizeDocument(PROVIDER_ID, {
      id: invoice.object_id, title: `Invoice ${invoice.number}, ${date}`, category: 'Invoices', date,
      filename: `Shippo/${date.slice(0, 4)}/${date} Shippo invoice ${invoice.number}.json`, metadata: { invoice },
    });
  }

  async function paidInvoices(controller) {
    const invoices = await listInvoices(controller);
    if (!invoices.every(isReadable)) throw new Error('Shippo returned an invoice this extension can’t read.');
    const paid = invoices.filter(isPaid);
    return { paid, left: invoices.length - paid.length };
  }

  /** @type {FsdProvider} */
  const provider = {
    id: PROVIDER_ID,
    label: 'Shippo',
    isSupportedPage() {
      return Boolean(root.location) && `${root.location.origin}${root.location.pathname}`.replace(/\/$/, '') === PAGE;
    },
    findMountPoint() {
      return [...root.document.querySelectorAll('h1, h2')].find((heading) => /billing|invoices/i.test(heading.textContent || '')) || null;
    },
    renderControls(container) {
      container.replaceChildren(Object.assign(root.document.createElement('div'), { className: 'fsd-provider-status',
        textContent: 'Saves one file per paid invoice, with every label on it. An open invoice is left out until Shippo charges it.' }));
    },
    async readOptions() { return {}; },
    async discoverDocuments(options, report, controller) {
      return (await paidInvoices(controller)).paid.map(toDocument);
    },
    async downloadDocument(document, report, controller) {
      return app.receiptFile(await fetchReceipt(document.metadata.invoice, controller), document.filename);
    },
    receiptImport: {
      async list(report, controller) {
        const { paid, left } = await paidInvoices(controller);
        return { left, leftReason: 'not charged yet',
          receipts: paid.map((invoice) => ({ orderId: String(invoice.number), title: toDocument(invoice).title, entry: invoice })) };
      },
      fetch: (invoice, report, controller) => fetchReceipt(invoice, controller),
      delayMs: DELAY_MS,
    },
    helpers: { toReceipt, cents },
  };

  app.providers[PROVIDER_ID] = provider;
})(globalThis);
