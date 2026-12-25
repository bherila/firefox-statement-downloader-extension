(function registerDoorDashProvider(root) {
  'use strict';

  const app = root.FinancialStatementDownloader = root.FinancialStatementDownloader || {};
  app.providers = app.providers || {};

  const PROVIDER_ID = 'doordash';
  const ORIGIN = 'https://www.doordash.com';
  const LIST_URL = `${ORIGIN}/graphql/getConsumerOrdersWithDetails?operation=getConsumerOrdersWithDetails`;
  const PAGE_SIZE = 20;
  const MAX_PAGES = 200;
  const DELAY_MS = 2000;
  const MAX_ITEMS = 500;
  const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  // Only what identifies an order. Names, addresses and items are left out of the request.
  const QUERY = `query getConsumerOrdersWithDetails($offset: Int!, $limit: Int!, $includeCancelled: Boolean, $orderFilterType: OrderFilterType) {
  getConsumerOrdersWithDetails(offset: $offset, limit: $limit, includeCancelled: $includeCancelled, orderFilterType: $orderFilterType) {
    orderUuid
    createdAt
    submittedAt
    cancelledAt
    fulfilledAt
    store {
      name
    }
  }
}`;

  function stopIfAsked(controller) {
    if (app.isStopped(controller)) throw Object.assign(new Error('Stopped.'), { stopped: true });
  }

  function refusal(response, what) {
    const { status } = response;
    return Object.assign(new Error(status === 401 ? 'Sign in to DoorDash again.' : `DoorDash refused ${what} (HTTP ${status}).`),
      { status, sessionExpired: status === 401, blocked: status === 403 || status === 429 });
  }

  async function pause(controller) {
    await Promise.race([app.sleep(Math.round(DELAY_MS * (0.7 + Math.random() * 0.6))), app.waitForStop(controller)]);
    stopIfAsked(controller);
  }

  function csrfToken() {
    const entry = String(root.document.cookie || '').split('; ').find((part) => part.startsWith('csrf_token='));
    return entry ? entry.slice('csrf_token='.length) : '';
  }

  /** The calendar day of an instant where the store is, since that is the day the receipt and the card show. */
  function localDate(instant, timeZone) {
    const date = new Date(instant);
    if (Number.isNaN(date.getTime())) return null;
    const format = (zone) => {
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' })
        .formatToParts(date).map(({ type, value }) => [type, value]));
      return `${parts.year}-${parts.month}-${parts.day}`;
    };
    try { return format(timeZone || undefined); } catch (error) { return format(undefined); }
  }

  async function listOrders(report, controller) {
    const orders = new Map();
    for (let page = 0; page < MAX_PAGES; page += 1) {
      stopIfAsked(controller);
      const response = await root.fetch(LIST_URL, {
        method: 'POST', credentials: 'include',
        headers: { Accept: '*/*', 'Content-Type': 'application/json', 'x-csrftoken': csrfToken(),
          'x-channel-id': 'marketplace', 'x-experience-id': 'doordash' },
        body: JSON.stringify({ operationName: 'getConsumerOrdersWithDetails', query: QUERY,
          variables: { offset: page * PAGE_SIZE, limit: PAGE_SIZE, includeCancelled: true, orderFilterType: 'ORDER_FILTER_TYPE_UNSPECIFIED' } }),
      });
      if (!response.ok) throw refusal(response, 'the order list');
      const rows = (await response.json())?.data?.getConsumerOrdersWithDetails;
      if (!Array.isArray(rows)) throw new Error('DoorDash did not return an order list. Reload the page and try again.');
      const before = orders.size;
      for (const row of rows) {
        if (UUID.test(String(row?.orderUuid))) orders.set(row.orderUuid, row);
      }
      // A short page isn't proof of the end, so the list ends when nothing new comes back.
      if (orders.size === before) return [...orders.values()];
      if (typeof report === 'function') report(`Found ${orders.size} DoorDash orders so far…`);
      await pause(controller);
    }
    throw new Error('DoorDash returned too many orders to list.');
  }

  /** The object that follows `"key":` in the page's data, read without parsing the rest. */
  function objectAfter(text, key) {
    const start = text.search(new RegExp(`"${key}":\\[?\\{`));
    if (start < 0) return null;
    const from = text.indexOf('{', start);
    let depth = 0;
    let quoted = false;
    for (let index = from; index < text.length; index += 1) {
      const character = text[index];
      if (quoted) {
        if (character === '\\') index += 1;
        else if (character === '"') quoted = false;
      } else if (character === '"') quoted = true;
      else if (character === '{') depth += 1;
      else if (character === '}') {
        depth -= 1;
        if (depth === 0) {
          try { return JSON.parse(text.slice(from, index + 1)); } catch (error) { return null; }
        }
      }
    }
    return null;
  }

  /** A text value of the page's data. `$$` is an escaped dollar sign; any other `$` is a reference, not text. */
  function plain(value) {
    if (typeof value !== 'string') return null;
    if (value.startsWith('$$')) return value.slice(1);
    return value.startsWith('$') ? null : value;
  }

  const clean = (value, max) => (plain(value) || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const wholeCents = (value) => (Number.isSafeInteger(value) ? value : null);

  function readCharges(receipt, warnings) {
    const charges = [];
    let total = null;
    for (const line of receipt.lineItems || []) {
      const amount = wholeCents(line?.finalMoney?.unitAmount);
      const label = clean(line?.label, 300);
      if (amount === null || !label) {
        warnings.push('unparsed_charges');
        continue;
      }
      // The sign is only in the printed amount.
      const signed = /^\s*[-−]/.test(plain(line.finalMoney.displayString) || '') ? -Math.abs(amount) : amount;
      if (line.chargeId === 'TOTAL') total = signed;
      else charges.push({ label, amount_cents: signed });
    }
    if (total === null) warnings.push('order_total_missing');
    else if (charges.reduce((sum, charge) => sum + charge.amount_cents, 0) !== total) warnings.push('charges_total_mismatch');
    return { charges, total };
  }

  function readItems(receipt, warnings) {
    const items = [];
    for (const cart of receipt.orders || []) {
      for (const line of cart?.orderItemsList || []) {
        const title = clean(line?.item?.name, 2000);
        if (!title) {
          warnings.push('unparsed_items');
          continue;
        }
        const quantity = Number.isFinite(line.quantity) && line.quantity > 0 ? line.quantity : null;
        // This price includes the chosen options; the item's own price doesn't.
        const price = wholeCents(line.unitPriceMonetaryFields?.unitAmount);
        const weighed = Number(line.weightedActualQuantity) > 0;
        const options = (line.optionsList || []).map((option) => clean(option?.itemExtraOption?.name, 300)).filter(Boolean).join(', ');
        items.push({
          title, detail: options ? options.slice(0, 2000) : null, quantity, quantity_unit: null, unit_price_cents: price,
          line_total_cents: price !== null && Number.isSafeInteger(quantity) && !weighed ? price * quantity : null,
        });
      }
    }
    if (!items.length || items.length > MAX_ITEMS) warnings.push('unparsed_items');
    return items.slice(0, MAX_ITEMS);
  }

  function readPayments(receipt) {
    const payments = [];
    for (const detail of receipt.paymentChargeDetailsList || []) {
      for (const payment of detail?.dataList || []) {
        const amount = wholeCents(payment?.netAmount?.unitAmount);
        if (amount === null) continue;
        const method = payment.paymentMethod || {};
        const last4 = plain(method.last4);
        const wallet = clean(method.wallet?.type, 20).replace(/_/g, ' ').toLowerCase().replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
        payments.push({ method: `${clean(method.brand, 30) || 'Card'}${wallet ? ` (${wallet})` : ''}`,
          last4: /^\d{4}$/.test(last4 || '') ? last4 : null, amount_cents: amount });
      }
    }
    return payments.slice(0, 20);
  }

  /** Turns an order page's own data into the receipt pf stores. Who ordered and where it went are never read. */
  function toReceipt(order, text) {
    const receipt = objectAfter(text, 'getConsumerOrderReceipt');
    if (!receipt) throw new Error('DoorDash’s order page had no receipt.');
    const warnings = [];
    const { charges, total } = readCharges(receipt, warnings);
    const items = readItems(receipt, warnings);
    const orderDate = localDate(order.submittedAt || order.createdAt, plain(objectAfter(text, 'merchantDetails')?.timezone));
    if (!orderDate) warnings.push('order_date_missing');
    return {
      schema: 'doordash.receipt.v1', marketplace: 'doordash.com', currency: 'USD',
      order_id: order.orderUuid.replaceAll('-', ''), source_url: `${ORIGIN}/orders/${order.orderUuid}`,
      store_name: clean(receipt.storeName, 300) || clean(order.store?.name, 300) || null,
      order_date_text: orderDate, status_text: order.cancelledAt ? 'Cancelled' : 'Completed', delivery_date_text: null,
      items, charges, payments: readPayments(receipt), total_cents: total, warnings: [...new Set(warnings)],
    };
  }

  async function fetchPage(orderUuid) {
    // The site's own request for an order it opens from the list.
    const response = await root.fetch(`${ORIGIN}/orders/${orderUuid}`, { credentials: 'include', headers: { Accept: '*/*', RSC: '1' } });
    if (!response.ok) throw refusal(response, 'an order');
    if (response.url && !new URL(response.url).pathname.endsWith(`/orders/${orderUuid}`)) {
      throw Object.assign(new Error('Sign in to DoorDash again.'), { sessionExpired: true });
    }
    return response.text();
  }

  async function fetchReceipt(order, controller) {
    stopIfAsked(controller);
    return toReceipt(order, await fetchPage(order.orderUuid));
  }

  /** The order as its own page describes it, or null until it is delivered, picked up or cancelled. */
  function orderFromPage(orderUuid, text) {
    const details = objectAfter(text, 'orderDetails');
    const placed = objectAfter(text, 'getConsumerOrdersPostCheckout');
    if (details?.orderUuid !== orderUuid || placed?.orderUuid !== orderUuid) throw new Error('DoorDash’s order page described another order.');
    const status = String(plain(details.orderStatus));
    const cancelled = /cancel/i.test(status);
    if (!cancelled && status !== 'order_completed') return null;
    const submittedAt = String(placed.submittedAt).replace(/^\$D/, '');
    return { orderUuid, submittedAt, createdAt: null, fulfilledAt: cancelled ? null : submittedAt, cancelledAt: cancelled ? submittedAt : null, store: null };
  }

  async function message(action, extra = {}) {
    const result = await root.browser.runtime.sendMessage({ action, ...extra });
    if (!result?.ok) throw new Error(result?.error || 'The extension background is unavailable.');
    return result;
  }

  const openOrder = () => app.doordash.orderOf(root.location?.href);
  let observed = null;

  /**
   * Saves the receipt of the order the person has open. DoorDash draws it from data the page doesn't
   * keep, so this repeats the page's own request, once each time an order is opened. It never retries.
   */
  async function observeOpenOrder() {
    const orderUuid = openOrder();
    if (observed === orderUuid) return;
    observed = orderUuid;
    if (!orderUuid || root.browser.extension?.inIncognitoContext) return;
    const policy = await message('doordashCapturePolicy');
    if (!policy.enabled || policy.saved || openOrder() !== orderUuid) return;
    let receipt = null;
    try {
      const text = await fetchPage(orderUuid);
      const order = orderFromPage(orderUuid, text);
      if (order) receipt = toReceipt(order, text);
    } catch (error) {
      if (openOrder() === orderUuid) await message('doordashPageStatus', { state: 'unreadable' });
      return;
    }
    if (receipt && openOrder() === orderUuid) await message('captureDoorDashReceipt', { receipt });
  }

  /** An order still on its way has no final receipt yet. */
  const isFinished = (order) => Boolean(order.fulfilledAt || order.cancelledAt);

  function toDocument(order) {
    const date = localDate(order.submittedAt || order.createdAt, null) || 'undated';
    const store = clean(order.store?.name, 80) || 'DoorDash';
    const name = store.replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '') || 'Order';
    return app.normalizeDocument(PROVIDER_ID, {
      id: order.orderUuid, title: `${store}, ${date}`, category: 'Receipts', date,
      filename: `DoorDash/${date.slice(0, 4)}/${date} ${name} ${order.orderUuid.slice(0, 8)}.json`, metadata: { order },
    });
  }

  async function discoverDocuments(options, report, controller) {
    return (await listOrders(report, controller)).filter(isFinished).map(toDocument);
  }

  /** @type {FsdProvider} */
  const provider = {
    id: PROVIDER_ID,
    label: 'DoorDash',
    // An open order saves itself, so it gets no button. The order list does.
    passive: () => Boolean(openOrder()),
    observePage: observeOpenOrder,
    isSupportedPage() {
      return Boolean(root.location) && root.location.origin === ORIGIN && /^\/orders(?:\/|$)/.test(root.location.pathname);
    },
    findMountPoint() {
      return [...root.document.querySelectorAll('h1, h2')].find((heading) => /^orders$/i.test((heading.textContent || '').trim())) || null;
    },
    renderControls(container) {
      container.replaceChildren(Object.assign(root.document.createElement('div'), { className: 'fsd-provider-status',
        textContent: 'Saves one file per finished order, with its items, charges and payment.' }));
    },
    async readOptions() { return {}; },
    discoverDocuments,
    async downloadDocument(document, report, controller) {
      return app.receiptFile(await fetchReceipt(document.metadata.order, controller), document.filename);
    },
    receiptImport: {
      async list(report, controller) {
        const orders = await listOrders(report, controller);
        const finished = orders.filter(isFinished);
        return { left: orders.length - finished.length, leftReason: 'not finished yet',
          receipts: finished.map((order) => ({ orderId: order.orderUuid.replaceAll('-', ''), title: toDocument(order).title, entry: order })) };
      },
      fetch: (order, report, controller) => fetchReceipt(order, controller),
      delayMs: DELAY_MS,
    },
    helpers: { localDate, objectAfter, orderFromPage, toReceipt, listOrders, observeOpenOrder },
  };

  app.providers[PROVIDER_ID] = provider;
})(globalThis);
