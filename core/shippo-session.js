(function initializeShippoSession(root) {
  'use strict';

  const FSD = root.FinancialStatementDownloader || {};
  const API = 'https://service.goshippo.com';
  const APP = 'https://apps.goshippo.com/';
  const PAGE = /^https:\/\/apps\.goshippo\.com\/settings\/account\/billing(?:[/?#]|$)/;
  // The invoice reads the billing page makes, and nothing else.
  const READS = /^\/v1\/invoices\/(?:\?page=\d{1,4}&results=\d{1,3}|[a-f0-9]{16,64}(?:\/(?:items|adjustments)\?page=\d{1,4}&results=\d{1,3})?)$/;

  /**
   * Shippo's page signs its requests with a token it keeps to itself. The token is
   * noted from those requests, per tab, in memory only, and is never handed to a page.
   */
  function createShippoSession(options = {}) {
    const fetcher = options.fetcher || root.fetch.bind(root);
    const tokens = new Map();

    function observe(details) {
      if (!(details.tabId >= 0) || details.incognito || !String(details.originUrl || details.documentUrl || '').startsWith(APP)) return;
      const value = (details.requestHeaders || []).find((header) => header.name.toLowerCase() === 'authorization')?.value;
      if (/^(?:JWT|Bearer) \S+$/.test(value || '')) tokens.set(details.tabId, value);
    }

    async function get(tabId, path) {
      if (!READS.test(String(path))) throw new Error('This Shippo request is not allowed.');
      const token = tokens.get(tabId);
      if (!token) throw new Error('Reload the Shippo billing page, then try again.');
      const response = await fetcher(`${API}${path}`, {
        credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
        headers: { Accept: 'application/json', Authorization: token, 'Shippo-API-Version': '2014-02-11' },
      });
      if (!response.ok) {
        if (response.status === 401 && tokens.get(tabId) === token) tokens.delete(tabId);
        throw Object.assign(new Error(response.status === 401 ? 'Sign in to Shippo again, then reload the billing page.' : `Shippo refused the request (HTTP ${response.status}).`),
          { status: response.status });
      }
      return response.json();
    }

    return { observe, get, forget: (tabId) => { tokens.delete(tabId); } };
  }

  function start() {
    const { browser } = root;
    const session = createShippoSession();
    browser.webRequest.onBeforeSendHeaders.addListener((details) => { session.observe(details); }, { urls: [`${API}/*`] }, ['requestHeaders']);
    browser.tabs.onRemoved.addListener((tabId) => { session.forget(tabId); });
    browser.runtime.onMessage.addListener((message, sender) => {
      if (message?.action !== 'shippoGet' || !sender?.tab || sender.tab.incognito || sender.frameId !== 0 || !PAGE.test(sender.url || '')) return undefined;
      return session.get(sender.tab.id, message.path).then((body) => ({ ok: true, body }))
        .catch((error) => ({ ok: false, error: error.message || 'The Shippo request failed.', status: error.status }));
    });
  }

  FSD.shippoSession = { createShippoSession };
  root.FinancialStatementDownloader = FSD;
  if (root.browser?.webRequest?.onBeforeSendHeaders) start();
})(globalThis);
