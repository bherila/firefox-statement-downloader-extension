(function registerUbs(root) {
  'use strict';

  const app = root.FinancialStatementDownloader;
  const base = 'https://ols.onesourcesso.ubs.com/CEFSWebApp/';
  const statements = 'Client_Statement_down';
  const taxes = 'Tax_Reports_down';
  // Only this frame holds the links. The drawer, progress and download inventory get opaque IDs.
  const links = new Map();
  const types = [
    { code: statements, label: 'Statements', date: 'monthYear', category: 'STMT', folder: 'Statements' },
    { code: 'CONFIRM_PAGE', label: 'Confirmations and notices', date: 'tradeDate', category: 'TC', folder: 'Confirmations' },
    { code: 'ADVICES', label: 'Transaction advices', date: 'tradeDate', category: 'TRANSACTIONS', folder: 'Advices' },
    { code: taxes, label: 'Tax reports', date: 'publicationDate', category: 'TAX', folder: 'Tax-Reports' },
  ];

  function check(controller) {
    if (app.isStopped(controller)) throw Object.assign(new Error('Stopped.'), { stopped: true });
  }

  function blocked(message) {
    return Object.assign(new Error(message), { blocked: true });
  }

  async function request(url, controller) {
    check(controller);
    const response = await root.fetch(url, { credentials: 'include', redirect: 'error', cache: 'no-store' })
      .catch(() => { throw blocked('UBS did not respond. Check your sign-in and try again.'); });
    check(controller);
    if (!response.ok) throw blocked('UBS refused the request (HTTP ' + response.status + '). Stop and check the site.');
    return response;
  }

  async function json(url, controller) {
    const response = await request(url, controller);
    return response.json().catch(() => { throw blocked('UBS did not return a document list. Check your sign-in.'); });
  }

  function validDate(date) {
    return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date))
      && new Date(date).toISOString().slice(0, 10) === date;
  }

  function usDate(date) {
    return date.slice(5, 7) + '/' + date.slice(8) + '/' + date.slice(0, 4);
  }

  // The statement picker sends whole months. A partial final month can
  // silently empty the result for the entire year, even for earlier months.
  function lastMonthEnd(date) {
    const next = new Date(date);
    next.setUTCDate(next.getUTCDate() + 1);
    next.setUTCDate(0);
    return next.toISOString().slice(0, 10);
  }

  function validate({ startDate, endDate, docTypes }) {
    if (!validDate(startDate) || !validDate(endDate) || startDate > endDate) throw new Error('Choose a valid date range.');
    if (Number(endDate.slice(0, 4)) - Number(startDate.slice(0, 4)) > 10) throw new Error('Search up to eleven calendar years at once.');
    if (!docTypes.length) throw new Error('Choose at least one document type.');
  }

  async function loadState() {
    const available = await json(base + 'documentTypeList', null);
    if (!Array.isArray(available)) throw new Error('Unexpected UBS document types.');
    const offered = types.filter((type) => available.some((row) => row.docTypeValue === type.code));
    if (!offered.length) throw new Error('No supported UBS document types are available.');
    return { offered };
  }

  function renderControls(container, state) {
    const dom = container.ownerDocument;
    const now = new Date();
    const row = dom.createElement('div');
    row.className = 'row';
    container.replaceChildren(row);
    // The tax year selector runs from the current year back through ten prior years.
    const today = [now.getFullYear(), app.pad2(now.getMonth() + 1), app.pad2(now.getDate())].join('-');
    for (const [name, caption, date] of [
      ['startDate', 'From', (now.getFullYear() - 10) + '-01-01'],
      ['endDate', 'To', today],
    ]) {
      const label = dom.createElement('label');
      const input = dom.createElement('input');
      input.type = 'date';
      input.name = name;
      input.value = date;
      label.append(caption, input);
      row.append(label);
    }
    for (const type of state.offered) {
      const label = dom.createElement('label');
      const input = dom.createElement('input');
      input.type = 'checkbox';
      input.value = type.code;
      input.checked = true;
      label.append(input, type.label);
      container.append(label);
    }
    const note = dom.createElement('div');
    note.className = 'fsd-provider-status';
    note.textContent = 'Searches every listed account, including years outside the table. Tax reports use whole tax years.';
    container.append(note);
  }

  async function readOptions(container) {
    const startDate = container.querySelector('input[name=startDate]').value;
    const endDate = container.querySelector('input[name=endDate]').value;
    const docTypes = [...container.querySelectorAll('input[type=checkbox]')].filter((el) => el.checked).map((el) => el.value);
    validate({ startDate, endDate, docTypes });
    return { startDate, endDate, docTypes, attempts: 1, delayMs: 1800 };
  }

  function documentUrl(value, code, id) {
    const link = new URL(value, base);
    const q = link.searchParams;
    if (link.origin !== new URL(base).origin || link.pathname !== '/CEFSWebApp/mergeDocument.do'
        || link.username || link.password || link.hash || q.size !== 2 || !id || typeof id !== 'string'
        || q.get('DocId') !== id || q.get('RetrieveType') !== code) {
      throw new Error('Unexpected UBS document link. Refresh the statements page.');
    }
    return link.href;
  }

  async function digest(value) {
    const data = new TextEncoder().encode(JSON.stringify(value));
    const hash = await root.crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  function readDate(value) {
    const raw = String(value ?? '').trim();
    const parts = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
    const date = parts ? [parts[3], parts[1].padStart(2, '0'), parts[2].padStart(2, '0')].join('-') : raw;
    return validDate(date) ? date : undefined;
  }

  async function makeDocument(row, account, type, year) {
    const url = documentUrl(row.descriptionURL, type.code, row.documentID);
    if (!row.account || ![account.accountNumber, account.accountNumberValue].includes(row.account)) {
      throw new Error('UBS returned a document for a different account.');
    }
    // The confirmations feed also contains notices without a usable trade
    // date. Keep those in the server-returned window without inventing a day.
    const confirmation = type.code === 'CONFIRM_PAGE';
    const date = readDate(row[type.date]) ?? (confirmation ? readDate(row.publicationDate) : undefined);
    if (!date && !confirmation) throw new Error('Unexpected UBS document date.');
    const id = await digest([account.accountNumberValue, type.code, row.documentID]);
    const label = 'Account-' + String(account.accountNumber).replace(/[^a-z0-9]/gi, '').slice(-4);
    const title = (date ?? 'undated') + '_' + type.folder + '_' + id.slice(0, 12);
    const folderYear = type.code === taxes || !date ? year : date.slice(0, 4);
    links.set(id, url);
    return {
      id, title, account: label, category: type.category, date,
      filename: ['UBS', label, type.folder, folderYear, title + '.pdf'].join('/'),
      metadata: { docType: type.code },
    };
  }

  async function discoverDocuments(options, report, controller) {
    validate(options);
    links.clear();
    const { startDate, endDate, docTypes } = options;
    const first = Number(startDate.slice(0, 4));
    const last = Number(endDate.slice(0, 4));
    const accounts = (await json(base + 'accountList', controller))?.accountList;
    if (!Array.isArray(accounts) || !accounts.length) throw new Error('UBS returned no accounts. Check your sign-in.');
    const found = new Map();
    const selected = types.filter((entry) => docTypes.includes(entry.code));
    const total = accounts.length * selected.length * (last - first + 1);
    let completed = 0;
    for (const account of accounts) {
      const number = account.accountNumberValue;
      if (!number || typeof number !== 'string' || !account.accountNumber) throw new Error('Unexpected UBS account list.');
      for (const type of selected) {
        for (let year = first; year <= last; year += 1) {
          check(controller);
          const q = new URLSearchParams({ RetrieveType: type.code, AcctNum: number });
          if (type.code === taxes) {
            q.set('TaxYear', String(year));
            q.set('TaxType', 'All');
          } else {
            let from = year === first ? startDate : year + '-01-01';
            let to = year === last ? endDate : year + '-12-31';
            if (type.code === statements) {
              from = from.slice(0, 8) + '01';
              to = lastMonthEnd(to);
              if (from > to) {
                completed++;
                continue;
              }
            }
            q.set('searchStartDate', usDate(from));
            q.set('searchEndDate', usDate(to));
          }
          report?.({ message: (completed + 1) + '/' + total + ' · Checking UBS ' + type.label.toLowerCase() + ' for ' + year + '…' });
          await app.sleep(700 + Math.random() * 600);
          const rows = await json(base + 'dh_olsprocessor.do?' + q, controller);
          check(controller);
          if (!Array.isArray(rows)) throw new Error('Unexpected UBS document list.');
          for (const row of rows) {
            check(controller);
            const file = await makeDocument(row, account, type, year);
            if (type.code === taxes || !file.date || (file.date >= startDate && file.date <= endDate)) found.set(file.id, file);
          }
          completed++;
        }
      }
    }
    const undated = [...found.values()].filter(file => !file.date).length;
    if (undated) report?.({ message: undated + ' undated confirmations or notices included by search year.' });
    return [...found.values()].sort((a, b) => a.filename.localeCompare(b.filename));
  }

  async function downloadDocument(file, report, controller) {
    const link = links.get(file.id);
    if (!link) throw blocked('Find UBS documents again to refresh the links.');
    const response = await request(link, controller);
    const data = new Uint8Array(await response.arrayBuffer());
    check(controller);
    const decode = new TextDecoder();
    if (!decode.decode(data.subarray(0, 5)).startsWith('%PDF-') || !decode.decode(data.slice(-1024)).includes('%%EOF')) {
      throw blocked('UBS returned an incomplete PDF or a sign-in page. Check the document on the site.');
    }
    return { data, contentType: 'application/pdf' };
  }

  /** @type {FsdProvider} */
  const provider = {
    id: 'ubs', label: 'UBS WMA', requiresDateRange: true, docTypes: types,
    deferDrawer: true,
    matches: (url) => [base + 'dh_statementsreports.do', base + 'callhome.do'].includes(url.split(/[?#]/)[0]),
    isSupportedPage: () => provider.matches(root.location.href),
    // The dashboard has several unrelated widgets. Use the fixed launcher there.
    findMountPoint: () => root.location.href.split(/[?#]/)[0] === base + 'callhome.do'
      ? null : root.document.querySelector('main h1, h1, [role="heading"]'),
    loadState, renderControls, readOptions, discoverDocuments, downloadDocument,
  };

  app.providers = app.providers || {};
  app.providers.ubs = provider;
})(globalThis);
