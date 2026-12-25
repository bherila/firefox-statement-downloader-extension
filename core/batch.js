(function initializeBatch(root) {
  'use strict';

  const namespace = root.FinancialStatementDownloader || {};

  function createStopController() {
    let stopped = false;
    let reason = null;
    let resolveStopped;
    const stoppedPromise = new Promise((resolve) => {
      resolveStopped = resolve;
    });
    const signal = {
      get aborted() {
        return stopped;
      },
      get reason() {
        return reason;
      },
      wait() {
        return stoppedPromise;
      },
    };
    return {
      stop(nextReason = 'stopped by user') {
        if (stopped) return;
        stopped = true;
        reason = nextReason;
        resolveStopped(nextReason);
      },
      requestStop(nextReason) {
        this.stop(nextReason);
      },
      get stopped() {
        return stopped;
      },
      get reason() {
        return reason;
      },
      signal,
      waitForStop() {
        return stoppedPromise;
      },
    };
  }

  function isStopped(controller) {
    return Boolean(
      controller && (
        controller.stopped ||
        controller.aborted ||
        (controller.signal && controller.signal.aborted)
      )
    );
  }

  function errorMessage(error) {
    return error && error.message ? error.message : String(error);
  }

  function waitForStop(controller) {
    if (!controller) return new Promise(() => {});
    if (isStopped(controller)) return Promise.resolve(controller.reason);
    if (typeof controller.waitForStop === 'function') return controller.waitForStop();
    if (controller.signal && typeof controller.signal.wait === 'function') return controller.signal.wait();
    if (controller.signal && typeof controller.signal.addEventListener === 'function') {
      return new Promise((resolve) => controller.signal.addEventListener('abort', () => resolve(controller.signal.reason), { once: true }));
    }
    return new Promise(() => {});
  }

  async function waitUnlessStopped(promise, controller) {
    if (isStopped(controller)) return false;
    const outcome = await Promise.race([
      Promise.resolve(promise).then(() => true),
      waitForStop(controller).then(() => false),
    ]);
    return outcome && !isStopped(controller);
  }

  /** @param {FsdRunBatchInput} [input] */
  async function runBatch({ provider, options = {}, controller, report } = {}) {
    if (!provider || typeof provider !== 'object') {
      throw new TypeError('provider is required');
    }
    if (typeof provider.id !== 'string' || provider.id.trim() === '') {
      throw new TypeError('provider.id must be a non-empty string');
    }
    if (typeof provider.discoverDocuments !== 'function') {
      throw new TypeError('provider.discoverDocuments must be a function');
    }
    if (typeof provider.downloadDocument !== 'function') {
      throw new TypeError('provider.downloadDocument must be a function');
    }

    const notify = typeof report === 'function' ? report : () => {};
    const stopController = controller || createStopController();
    const storage = options.storage || namespace.createProviderStorage(provider.id);
    const attempts = options.attempts === undefined ? 3 : options.attempts;
    const retryDelayMs = options.retryDelayMs === undefined ? 1000 : options.retryDelayMs;
    const delayMs = options.delayMs === undefined ? 1000 : options.delayMs;
    const wait = options.sleep || namespace.sleep || ((ms) => new Promise((resolve) => root.setTimeout(resolve, ms)));

    // A fixed cadence between downloads is itself a recognisable signature, so
    // the gap is spread around delayMs rather than sleeping on a metronome.
    const jitterRatio = options.jitterRatio === undefined ? 0.5 : options.jitterRatio;
    const random = options.random || Math.random;

    if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 2) {
      throw new RangeError('options.jitterRatio must be between 0 and 2');
    }
    if (typeof random !== 'function') {
      throw new TypeError('options.random must be a function');
    }

    function nextDelay() {
      if (jitterRatio === 0) return delayMs;
      const spread = delayMs * jitterRatio;
      return Math.max(0, Math.round(delayMs - spread / 2 + random() * spread));
    }

    function fileProgress(index) {
      return {
        current: index + 1,
        total: documents.length,
        remaining: Math.max(0, documents.length - index - 1),
      };
    }

    function progressLabel(progress) {
      return `File ${progress.current} of ${progress.total}`;
    }

    if (!Number.isInteger(attempts) || attempts < 1) {
      throw new RangeError('options.attempts must be a positive integer');
    }
    if (!Number.isFinite(delayMs) || delayMs < 0 || !Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
      throw new RangeError('batch delays must be non-negative numbers');
    }

    const summary = {
      discovered: 0,
      attempted: 0,
      downloaded: 0,
      skipped: 0,
      failed: 0,
      stopped: false,
      failures: [],
    };

    notify({
      type: 'discovery-start',
      provider: provider.id,
      message: `Finding ${provider.label || provider.id} documents…`,
    });
    let discovered;
    try {
      // A caller that has already previewed the range passes the documents back
      // so the listing is not requested a second time.
      discovered = Array.isArray(options.documents)
        ? options.documents
        : await provider.discoverDocuments(options, notify, stopController);
    } catch (error) {
      if (!isStopped(stopController)) throw error;
      summary.stopped = true;
      notify({
        type: 'batch-complete',
        provider: provider.id,
        summary,
        message: 'Stopped during document discovery.',
      });
      return summary;
    }
    if (!Array.isArray(discovered)) {
      throw new TypeError('provider.discoverDocuments must return an array');
    }
    const documents = await namespace.disambiguateFilenames(
      discovered.map((document) => namespace.normalizeDocument(provider.id, document)),
    );
    summary.discovered = documents.length;
    notify({
      type: 'discovery-complete',
      provider: provider.id,
      count: documents.length,
      message: `Found ${documents.length} document${documents.length === 1 ? '' : 's'}.`,
    });

    async function isInDownloadHistory(document) {
      if (options.checkDownloadHistory === false) {
        return false;
      }
      const result = await root.browser.runtime.sendMessage({
        action: 'checkDownloaded', document: descriptor(document), relPath: document.filename,
      });
      if (typeof result?.exists !== 'boolean') throw new Error(result?.error || 'Cannot verify download history.');
      return result.exists;
    }

    // Only stable descriptors cross the boundary. Never copy provider
    // metadata wholesale: it can include signed URLs or an entire receipt.
    function descriptor(document) {
      const m = document.metadata || {};
      return {
        provider: provider.id, id: document.id, category: document.category, date: document.date || null,
        rawType: m.rawType || m.claimType || m.reportType || m.docType || m.kind || document.category,
        scope: m.acctNum || m.householdNum || m.accountId || m.keyAccountNo || (m.plan && [m.client, m.plan]) || m.profileId
          || (provider.id === 'meritain' ? document.id.split(':').slice(0, 3).join(':') : document.account) || provider.id,
      };
    }

    async function finishDownload(document, outcome) {
      if (outcome?.downloaded === true) return;
      const url = typeof outcome === 'string' ? outcome : outcome?.url;
      if (!outcome?.data && !url) throw new Error('Provider returned no download.');
      const result = await root.browser.runtime.sendMessage({
        document: descriptor(document), filename: outcome.filename || document.filename,
        ...(outcome.data ? { action: 'downloadData', data: outcome.data, contentType: outcome.contentType }
          : { action: 'download', url }),
      });
      if (result?.ok !== true) {
        throw Object.assign(new Error(result?.error || 'background download failed'), { blocked: result?.blocked });
      }
      return result;
    }

    async function downloadWithRetries(document, progress) {
      let lastError;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        if (isStopped(stopController)) {
          return { stopped: true };
        }
        try {
          const outcome = await provider.downloadDocument(document, notify, stopController);
          // Once handed to Firefox the outcome may be uncertain (timeout,
          // lost reply). Retrying here can create another copy on disk.
          return { payload: outcome };
        } catch (error) {
          lastError = error;
          if (isStopped(stopController) || (error && error.stopped)) {
            return { stopped: true };
          }
          if ((error && (error.blocked || error.sessionExpired)) || attempt === attempts || isStopped(stopController)) {
            break;
          }
          const retryMs = (error && error.status === 429 ? 4 : 1) * retryDelayMs * Math.pow(2, attempt - 1);
          notify({
            type: 'download-retry',
            provider: provider.id,
            document,
            attempt,
            attempts,
            delayMs: retryMs,
            error: errorMessage(error),
            ...progress,
            message: `${progressLabel(progress)}: Retrying ${document.title} (attempt ${attempt + 1} of ${attempts}; ${progress.remaining} remaining)…`,
          });
          if (!await waitUnlessStopped(wait(retryMs), stopController)) {
            return { stopped: true };
          }
        }
      }
      throw lastError;
    }

    for (let index = 0; index < documents.length; index += 1) {
      const document = documents[index];
      const progress = fileProgress(index);
      if (isStopped(stopController)) {
        summary.stopped = true;
        break;
      }

      try {
        // Old boolean completion flags were written at acceptance time.
        // Only an explicit folder import can stand in for download evidence.
        if (await storage.isImported?.(document) || await isInDownloadHistory(document)) {
          summary.skipped += 1;
          notify({
            type: 'document-skipped',
            provider: provider.id,
            document,
            ...progress,
            message: `${progressLabel(progress)}: Skipped ${document.title}; it was already downloaded (${progress.remaining} remaining).`,
          });
          continue;
        }

        summary.attempted += 1;
        notify({
          type: 'download-start',
          provider: provider.id,
          document,
          ...progress,
          message: `${progressLabel(progress)}: Downloading ${document.title} (${progress.remaining} remaining)…`,
        });
        const outcome = await downloadWithRetries(document, progress);
        if (outcome.stopped) {
          summary.stopped = true;
          break;
        }
        const saved = await finishDownload(document, outcome.payload);
        if (saved?.skipped) {
          summary.skipped += 1;
          continue;
        }
        await storage.markDone(document);
        summary.downloaded += 1;
        notify({
          type: 'download-complete',
          provider: provider.id,
          document,
          ...progress,
          message: `${progressLabel(progress)}: Downloaded ${document.title} (${progress.remaining} remaining).`,
        });
      } catch (error) {
        summary.failed += 1;
        summary.failures.push({ id: document.id, error: errorMessage(error) });
        notify({
          type: 'download-failed',
          provider: provider.id,
          document,
          error: errorMessage(error),
          level: 'error',
          ...progress,
          message: `${progressLabel(progress)}: Failed ${document.title}: ${errorMessage(error)} (${progress.remaining} remaining).`,
        });
        // Neither a refusal nor a lapsed sign-in gets better by asking for the next file.
        if (error && (error.blocked || error.sessionExpired)) {
          summary.stopped = true;
          stopController.stop(errorMessage(error));
          break;
        }
      }

      if (isStopped(stopController)) {
        summary.stopped = true;
        break;
      }
      if (delayMs > 0 && index < documents.length - 1) {
        if (!await waitUnlessStopped(wait(nextDelay()), stopController)) {
          summary.stopped = true;
          break;
        }
      }
    }

    summary.stopped = summary.stopped || isStopped(stopController);
    notify({
      type: 'batch-complete',
      provider: provider.id,
      summary,
      message: summary.stopped
        ? `Stopped: ${summary.downloaded} downloaded, ${summary.skipped} skipped, ${summary.failed} failed.`
        : `Finished: ${summary.downloaded} downloaded, ${summary.skipped} skipped, ${summary.failed} failed.`,
    });
    return summary;
  }

  Object.assign(namespace, { createStopController, isStopped, waitForStop, runBatch });
  root.FinancialStatementDownloader = namespace;
})(globalThis);
