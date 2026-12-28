(function initializePfClient(root) {
  'use strict';

  const FSD = root.FinancialStatementDownloader || {};
  const ORIGIN = 'https://pfifi.com';
  const API = `${ORIGIN}/api/agent/v1`;
  const SCOPE = 'finance:read finance:write';
  // Only the public client id is stored. Tokens live in this closure and end
  // with the Firefox session, or when access is disconnected.
  const CLIENT_KEY = 'fsd:pf:client';
  const EXPIRY_MARGIN_MS = 30000;

  function base64Url(bytes) {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return root.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function randomValue() {
    return base64Url(root.crypto.getRandomValues(new Uint8Array(32)));
  }

  async function challengeFor(verifier) {
    return base64Url(new Uint8Array(await root.crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  }

  async function sha256(bytes) {
    return [...new Uint8Array(await root.crypto.subtle.digest('SHA-256', bytes))]
      .map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  function signInNeeded(message = 'Connect to pf again.') {
    return Object.assign(new Error(message), { status: 401, code: 'pf_sign_in' });
  }

  function retryAfterMs(response) {
    const header = response.headers?.get('Retry-After')?.trim() || '';
    const wait = /^\d+(?:\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
    return Number.isFinite(wait) && wait > 0 ? wait : 0;
  }

  function createPfClient(options = {}) {
    const fetcher = options.fetcher || root.fetch.bind(root);
    const browserApi = options.browser || root.browser;
    let tokens = null;
    let connecting = null;
    let refreshing = null;
    // Bumped by disconnect, so a sign-in or refresh already in flight can't
    // bring the connection back.
    let generation = 0;

    async function send(url, init = {}) {
      const controller = new AbortController();
      const timer = root.setTimeout(() => controller.abort(), 60000);
      try {
        const response = await fetcher(url, {
          credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
          ...init, signal: controller.signal, headers: { Accept: 'application/json', ...init.headers },
        });
        let body = null;
        try { body = await response.json(); } catch (error) { /* The status still says what happened. */ }
        if (response.ok) return body;
        const needsAccountDetail = response.status === 403 && url === `${API}/finance/statement-coverage/compare`
          && body?.reason === 'missing_permission' && body.detail === 'finance.accounts.detail';
        const message = needsAccountDetail
          ? 'Check that you connected the right pf account. To compare statements, ask your pf administrator for “Accounts: detailed view”.'
          : [body?.message, body?.error_description].find((value) => typeof value === 'string' && value);
        throw Object.assign(new Error(message ? message.slice(0, 500) : `pf returned HTTP ${response.status}.`), {
          status: response.status, code: typeof body?.error === 'string' ? body.error : null, retryAfterMs: retryAfterMs(response),
        });
      } finally {
        root.clearTimeout(timer);
      }
    }

    async function clientId(redirectUri) {
      const saved = (await browserApi.storage.local.get(CLIENT_KEY))[CLIENT_KEY];
      if (saved?.redirectUri === redirectUri && typeof saved.id === 'string' && saved.id) return saved.id;
      const registered = await send(`${ORIGIN}/oauth/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'Statement downloader for Firefox', redirect_uris: [redirectUri],
          token_endpoint_auth_method: 'none', scope: SCOPE }),
      });
      if (typeof registered?.client_id !== 'string' || !registered.client_id) throw new Error('pf did not register this browser.');
      await browserApi.storage.local.set({ [CLIENT_KEY]: { id: registered.client_id, redirectUri } });
      return registered.client_id;
    }

    async function requestTokens(fields) {
      const result = await send(`${ORIGIN}/oauth/token`, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString(),
      });
      if (typeof result?.access_token !== 'string' || !result.access_token) throw new Error('pf did not return an access token.');
      return {
        access: result.access_token,
        refresh: typeof result.refresh_token === 'string' ? result.refresh_token : null,
        expiresAt: Date.now() + (Number(result.expires_in) || 0) * 1000,
        clientId: fields.client_id,
      };
    }

    async function signIn() {
      const started = generation;
      const redirectUri = browserApi.identity.getRedirectURL();
      const id = await clientId(redirectUri);
      const verifier = randomValue();
      const state = randomValue();
      const url = `${ORIGIN}/oauth/authorize?${new URLSearchParams({
        response_type: 'code', client_id: id, redirect_uri: redirectUri, scope: SCOPE, state,
        code_challenge: await challengeFor(verifier), code_challenge_method: 'S256',
      })}`;
      let answer;
      try {
        answer = new URL(await browserApi.identity.launchWebAuthFlow({ url, interactive: true }));
      } catch (error) {
        // pf removes unused registrations. A window closed on that error page
        // looks like any other, so the next attempt registers again.
        await browserApi.storage.local.remove(CLIENT_KEY);
        throw signInNeeded('pf sign-in was closed before it finished.');
      }
      if (answer.origin + answer.pathname !== new URL(redirectUri).origin + new URL(redirectUri).pathname
        || answer.searchParams.get('state') !== state
        || (answer.searchParams.has('iss') && answer.searchParams.get('iss') !== ORIGIN)) {
        throw new Error('The pf sign-in answer did not match this request.');
      }
      if (answer.searchParams.has('error')) throw signInNeeded('pf access was not approved.');
      const code = answer.searchParams.get('code');
      if (!code) throw new Error('pf sign-in returned no code.');
      const received = await requestTokens({ grant_type: 'authorization_code', client_id: id, redirect_uri: redirectUri,
        code, code_verifier: verifier });
      if (generation !== started) throw signInNeeded('pf was disconnected during sign-in.');
      tokens = received;
    }

    function connect() {
      if (tokens) return Promise.resolve();
      if (!connecting) connecting = signIn().finally(() => { connecting = null; });
      return connecting;
    }

    function disconnect() {
      generation += 1;
      tokens = null;
    }

    // A refresh token works once, so concurrent requests must share one refresh.
    function refresh() {
      if (!refreshing) {
        const previous = tokens;
        const started = generation;
        refreshing = (async () => {
          if (!previous?.refresh) throw signInNeeded();
          const received = await requestTokens({ grant_type: 'refresh_token', client_id: previous.clientId, refresh_token: previous.refresh });
          if (generation !== started) throw signInNeeded();
          tokens = { ...received, refresh: received.refresh || previous.refresh };
        })().catch((error) => {
          if (error.status === 400 || error.status === 401) {
            if (tokens === previous) tokens = null;
            throw signInNeeded();
          }
          throw error;
        }).finally(() => { refreshing = null; });
      }
      return refreshing;
    }

    async function api(path, init = {}) {
      if (!tokens) throw signInNeeded();
      if (tokens.expiresAt - Date.now() < EXPIRY_MARGIN_MS) await refresh();
      const used = tokens;
      if (!used) throw signInNeeded();
      const attempt = () => {
        if (!tokens) throw signInNeeded();
        return send(`${API}${path}`, {
          ...init, headers: { ...init.headers, Authorization: `Bearer ${tokens.access}` } });
      };
      try {
        return await attempt();
      } catch (error) {
        if (error.status !== 401) throw error;
        if (tokens === used) await refresh();
        return attempt();
      }
    }

    const post = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    async function accounts() {
      const found = [];
      let cursor = null;
      for (let page = 0; page < 20; page += 1) {
        const result = await api(`/finance/accounts${cursor === null ? '' : `?cursor=${encodeURIComponent(cursor)}`}`);
        for (const account of result?.accounts || []) {
          found.push({ id: account.acct_id, name: String(account.acct_name || account.acct_id), closed: Boolean(account.when_closed) });
        }
        cursor = result?.next_cursor ?? null;
        if (cursor === null) return found;
      }
      throw new Error('pf returned too many accounts to list.');
    }

    async function compare(body) {
      const answer = await post('/finance/statement-coverage/compare', body).catch((error) => {
        if (error.status === 404) return null;
        throw error;
      });
      const result = answer?.result;
      if (!Array.isArray(result?.accounts) || !Array.isArray(result?.documents)) throw new Error('pf does not support finding missing statements yet.');
      return result;
    }

    /** One request for the tickets of up to ten files, each sent with `put`. */
    async function tickets(files, purpose) {
      const digests = await Promise.all(files.map(({ bytes }) => sha256(bytes)));
      const issued = (await post('/finance/uploads/tickets', { purpose,
        files: files.map(({ bytes, filename }, index) => ({ filename, size_bytes: bytes.length, sha256: digests[index] })) }))?.tickets;
      return files.map(({ bytes }, index) => {
        const reference = issued?.[index]?.staged_reference;
        const target = issued?.[index]?.upload?.url;
        if (typeof reference !== 'string' || typeof target !== 'string' || new URL(target).origin !== ORIGIN) {
          throw new Error('pf returned an unusable upload ticket.');
        }
        return { reference, target, bytes, digest: digests[index] };
      });
    }

    // The signed address is the credential here; the access token isn't sent.
    async function put({ reference, target, bytes, digest }) {
      const receipt = await send(target, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes });
      if (receipt?.sha256 !== digest) throw new Error('pf received different bytes than were sent.');
      return reference;
    }

    async function upload(bytes, filename, purpose) {
      const [ticket] = await tickets([{ bytes, filename }], purpose);
      return put(ticket);
    }

    async function compareReceipts(marketplace, orderIds) {
      const answer = await post('/finance/receipt-coverage/compare', { marketplace, order_ids: orderIds }).catch((error) => {
        if (error.status === 404) return null;
        throw error;
      });
      if (!Array.isArray(answer?.result?.orders)) throw new Error('pf does not support finding missing receipts yet.');
      return answer.result.orders;
    }

    async function importReceipts(references) {
      const results = (await post('/finance/receipt-imports', { staged_references: references, apply: true }))?.results;
      if (!Array.isArray(results) || results.length !== references.length) throw new Error('pf did not confirm the receipts.');
      return results;
    }

    async function importCashSnapshot(reference) {
      const answer = await post('/finance/gift-card-snapshot-imports', { staged_reference: reference, apply: true });
      if (answer?.mode !== 'applied' || answer.status !== 'received') throw new Error('pf did not confirm the balance page.');
      return { duplicate: answer.duplicate === true };
    }

    async function preview(stagedReference, hints = []) {
      const file = { staged_reference: stagedReference, ...(hints.length ? { accounts: hints } : {}) };
      const result = (await post('/finance/statement-imports/preview', { files: [file] }))?.previews?.[0];
      if (!result || typeof result.status !== 'string') throw new Error('pf returned no preview.');
      return result;
    }

    async function apply(previewId, confirm) {
      const result = (await post('/finance/statement-imports/apply', { imports: [{ preview_id: previewId, confirm }] }))?.results?.[0];
      if (result?.status !== 'applied') {
        throw Object.assign(new Error(result?.error?.message || 'pf did not confirm the import.'), { code: result?.error?.code || null });
      }
      return result;
    }

    const queue = (stagedReference, purpose, jobType, accountId) => post('/imports/jobs/staged', {
      staged_reference: stagedReference, purpose, job_type: jobType, ...(accountId ? { acct_id: accountId } : {}),
    });
    const linkSiteAccount = (site, siteAccount, accountId) => post('/finance/statement-account-links',
      { site, site_account: siteAccount, account_id: accountId, apply: true });
    const linkPrintedNumber = (previewId, block, accountId) => post('/finance/statement-account-links',
      { preview_id: previewId, block, account_id: accountId, apply: true });

    return { connect, disconnect, connected: () => tokens !== null, accounts, compare, upload, tickets, put, compareReceipts, importReceipts, importCashSnapshot, preview, apply, queue, linkSiteAccount, linkPrintedNumber };
  }

  FSD.pfClient = { ORIGIN, CLIENT_KEY, createPfClient };
  root.FinancialStatementDownloader = FSD;
})(globalThis);
