declare var FinancialStatementDownloader: any;

/**
 * The contract every provider must satisfy. content.js and core/ui.js call
 * these by name, so a provider missing one fails only at runtime, on the site,
 * unless its object literal is annotated `@type {FsdProvider}`.
 */
interface FsdProvider {
  id: string;
  label: string;
  /** Whether the provider claims the page the content script is running in. */
  isSupportedPage(): boolean;
  /** Element the launcher is inserted after; null falls back to a fixed button. */
  findMountPoint(): Element | null;
  renderControls(container: Element, state?: any): void;
  readOptions(container: Element): Promise<any>;
  discoverDocuments(options?: any, report?: any, controller?: any): Promise<any[]>;
  downloadDocument(document: any, report?: any, controller?: any): Promise<any>;
  /** Wait for a launcher click before mounting the drawer and loading provider controls. */
  deferDrawer?: boolean;
  loadState?(): Promise<any>;
  observePage?(): Promise<void>;
  /** Set by providers whose statements pf can be asked about and sent. */
  statementImport?: FsdStatementImport;
  /** Set by providers whose receipts pf can be asked about and sent. */
  receiptImport?: FsdReceiptImport;
  /** Saves what the person opens and mounts nothing. A function when that depends on the page. */
  passive?: boolean | (() => boolean);
  matches?(url: string): boolean;
  requiresDateRange?: boolean;
  docTypes?: Array<{ code: string; label: string }>;
  helpers?: Record<string, any>;
}

interface FsdStatementImport {
  /** Every statement the site offers, with the accounts each covers. `onRequest`: the site makes one for any period. */
  list(report?: any, controller?: any): Promise<{
    accounts: Array<{ ref: string; label: string; siteAccount: string; number: string | null }>;
    documents: Array<{ document: any; periodEnd: string; accounts: string[] }>;
    onRequest?: boolean;
  }>;
  /** Turns a downloaded file into one pf can read. */
  prepare?(outcome: any): { data: Uint8Array; filename: string };
  delayMs?: number;
}

interface FsdReceiptImport {
  /** Every final receipt the site has, and how many it left out. `orderId` is the id pf stores. */
  list(report?: any, controller?: any): Promise<{
    receipts: Array<{ orderId: string; title: string; entry: any }>;
    left: number;
    leftReason: string;
  }>;
  /** One receipt in the format pf stores. */
  fetch(entry: any, report?: any, controller?: any): Promise<any>;
  delayMs?: number;
}

interface FsdBatchOptions {
  [key: string]: any;
  attempts?: number;
  checkDownloadHistory?: boolean;
  delayMs?: number;
  jitterRatio?: number;
  random?: () => number;
  retryDelayMs?: number;
  sleep?: (milliseconds: number) => Promise<unknown>;
  storage?: any;
}

interface FsdRunBatchInput {
  controller?: any;
  options?: FsdBatchOptions;
  provider?: any;
  report?: (...args: any[]) => void;
}

interface Error {
  blocked?: boolean;
  sessionExpired?: boolean;
  status?: number;
  retryAfterMs?: number;
  stopped?: boolean;
}

declare namespace browser.runtime {
  interface MessageSender {
    origin?: string;
  }
}
