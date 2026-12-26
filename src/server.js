/**
 * bha-repair-bridge — the HTTP surface.
 *
 * Three routes and no more:
 *
 *   GET  /health            what is set, what is running, and whether writes are on
 *   GET  /health?deep=1     the proof that Claude Code reaches OpenRouter on this key
 *   GET  /health?deep=1&provider=backup   the same proof against the Anthropic backup (27 Oct 2026)
 *   POST /fix-workflow      one repair request from n8n's "BHA — Self Healer"
 *   POST /fix-code          a bug in Genie's own code, sent by Genie (5 Dec 2026, src/codeRepair.js)
 *   POST /propose-code      the same, stopped at a branch for a person to merge (26 Dec 2026)
 *
 * `/health` answers before any secret exists — that is how somebody finds out
 * which ones are still missing, so it must never depend on one.
 *
 * `/fix-workflow` answers 202 and does the work afterwards. n8n's HTTP node
 * would time out long before a ten-minute Claude Code run, and a repair that
 * only exists while a socket is open is a repair that a dropped connection can
 * erase. The result comes back by the two reports instead, never on this
 * response.
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { deepHealthTimeoutMs, dryRun, env, envMissing, port } from './config.js';
import { backupConfigured, primaryProvider, reachable } from './claude.js';
import { errText, log, logError } from './log.js';
import { accept, activeRepairs, busy, queued, recover, RequestError, running } from './repair.js';
import * as prepared from './prepared.js';
import * as mcp from './mcp.js';
import * as codeRepair from './codeRepair.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '5mb' }));

  // A body that is not JSON is the caller's mistake, answered as one rather
  // than as a 500 from deep inside the parser.
  app.use((err, _req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ ok: false, error: 'The body must be JSON.' });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ ok: false, error: 'The body is larger than this service accepts (5mb).' });
    }
    return next(err);
  });

  app.get('/health', async (req, res) => {
    const base = {
      ok: true,
      /** Running plus waiting. One runs at a time; the rest are queued. */
      busy: busy(),
      running: running(),
      queued: queued(),
      dry_run: dryRun(),
      env_missing: envMissing(),
      /** Whether prepared fixes (drafts for protected workflows and agents) can be made (30 Sep 2026). */
      n8n_mcp: mcp.configured(),
      /** Whether the Anthropic backup is set, for when OpenRouter refuses for credit (27 Oct 2026). */
      primary_provider: primaryProvider(),
      fallback_configured: backupConfigured(),
    };

    // 5 Dec 2026: ?code=1 proves the Genie push token can read, read CI and write, without a real bug.
    if (req.query.code === '1') {
      const code = await codeRepair.checkToken('genie');
      return res.json({ ...base, ok: code.ready, code_repair: code });
    }

    const deep = req.query.deep === '1' || req.query.deep === 'true';
    if (!deep) return res.json(base);

    /**
     * The deep check runs Claude Code for real, with no tools, and asks for one
     * word. It is the thing to run before trusting a repair: everything else on
     * this service can be right while the model is unreachable.
     */
    try {
      const provider = req.query.provider === 'backup' ? 'backup' : null;
      const r = await reachable(deepHealthTimeoutMs(), { provider });
      log(null, 'health.deep', { claude_reachable: r.claude_reachable, provider: r.provider, provider_fallback: r.provider_fallback, model: r.model, model_pinned: r.model_pinned, model_fallback: r.model_fallback, ms: r.ms, error: r.error });
      return res.json({
        ...base,
        ok: r.claude_reachable,
        claude_reachable: r.claude_reachable,
        model: r.model,
        model_pinned: r.model_pinned,
        model_fallback: r.model_fallback,
        provider: r.provider,
        provider_fallback: r.provider_fallback,
        backup_configured: r.backup_configured,
        said: r.said,
        checked_in_ms: r.ms,
        error: r.error,
      });
    } catch (e) {
      logError(null, 'health.deep.failed', errText(e));
      return res.json({ ...base, ok: false, claude_reachable: false, model: null, error: errText(e) });
    }
  });

  app.post('/fix-workflow', (req, res) => {
    const key = env('BRIDGE_KEY');
    const given = req.get('x-api-key');

    if (!key) {
      logError(null, 'fix-workflow.unconfigured', 'BRIDGE_KEY is not set, so every request is refused.');
      return res.status(503).json({ ok: false, error: 'BRIDGE_KEY is not set on this service, so it cannot authenticate anything. Nothing was accepted.' });
    }
    if (given !== key) {
      logError(null, 'fix-workflow.unauthorised', { has_header: Boolean(given) });
      return res.status(401).json({ ok: false, error: 'The x-api-key header is missing or wrong.' });
    }

    try {
      const accepted = accept(req.body ?? {});
      /**
       * `queue_position` is 0 for a repair that starts now and higher for one
       * waiting its turn (22 Sep 2026, with the global queue). The two fields
       * the contract names are unchanged; this one is added so the caller can
       * see that a repair is queued rather than lost.
       */
      return res.status(202).json({ accepted: true, repair_id: accepted.repair_id, ...(accepted.skipped ? {} : { queue_position: accepted.queue_position }) });
    } catch (e) {
      if (e instanceof RequestError) {
        logError(null, 'fix-workflow.rejected', e.message);
        return res.status(e.status).json({ ok: false, error: e.message });
      }
      logError(null, 'fix-workflow.error', errText(e));
      return res.status(500).json({ ok: false, error: `The request could not be accepted: ${errText(e)}` });
    }
  });

  /**
   * A bug in Genie's own code (5 Dec 2026). Genie sends it with the dashboard's inbound key, which Genie holds as
   * ENGINE_DASHBOARD_KEY and this service already holds for its reports. Answers 202; the result comes back by
   * the two reports (the dashboard's Repairs tab, and Genie's /api/genie/repair-result).
   */
  app.post(['/fix-code', '/propose-code'], (req, res) => {
    const key = env('DASHBOARD_INBOUND_KEY');
    if (!key) return res.status(503).json({ ok: false, error: 'DASHBOARD_INBOUND_KEY is not set on this service. Nothing was accepted.' });
    if (req.get('x-dashboard-key') !== key) {
      logError(null, 'fix-code.unauthorised', { has_header: Boolean(req.get('x-dashboard-key')) });
      return res.status(401).json({ ok: false, error: 'The x-dashboard-key header is missing or wrong.' });
    }
    try {
      const accepted = codeRepair.accept(req.body ?? {}, { propose: req.path === '/propose-code' });
      return res.status(202).json(accepted);
    } catch (e) {
      if (e instanceof codeRepair.CodeRequestError) return res.status(e.status).json({ ok: false, error: e.message });
      logError(null, 'fix-code.error', errText(e));
      return res.status(500).json({ ok: false, error: `The request could not be accepted: ${errText(e)}` });
    }
  });

  /** What is running and what is waiting, in order. Useful when a repair seems stuck. */
  app.get('/repairs/active', (_req, res) => res.json({ busy: busy(), ...activeRepairs() }));

  /**
   * Apply or Discard a prepared fix (30 Sep 2026). Called only by the dashboard's
   * server, with its own DASHBOARD_INBOUND_KEY, which this service already holds
   * for its reports. The bridge re-checks everything against n8n before acting.
   */
  app.post('/prepared/:repairId/:action', async (req, res) => {
    const key = env('DASHBOARD_INBOUND_KEY');
    if (!key || req.get('x-dashboard-key') !== key) return res.status(401).json({ ok: false, message: 'The x-dashboard-key header is missing or wrong.' });
    const { repairId, action } = req.params ?? {};
    const id = repairId ?? decodeURIComponent(String(req.path).split('/')[2] ?? '');
    const act = action ?? String(req.path).split('/')[3];
    const fix = req.body?.prepared_fix;
    if (!fix || (fix.kind !== 'workflow' && fix.kind !== 'agent')) return res.status(422).json({ ok: false, message: 'prepared_fix is missing or not a workflow or agent fix.' });
    try {
      const out =
        act === 'apply'
          ? await prepared.apply({ repairId: id, fix, executionId: req.body?.execution_id, failedNode: req.body?.failed_node })
          : act === 'discard'
            ? await prepared.discard({ fix })
            : { ok: false, message: `No action ${act}; use apply or discard.` };
      log(id, `prepared.${act}`, { ok: out.ok, message: out.message, by: req.body?.actor ?? null });
      return res.status(200).json(out);
    } catch (e) {
      logError(id, `prepared.${act}.error`, errText(e));
      return res.status(200).json({ ok: false, message: errText(e) });
    }
  });

  app.use((req, res) => res.status(404).json({ ok: false, error: `No route ${req.method} ${req.path}. This service has /health, /fix-workflow, /fix-code and /propose-code.` }));

  // eslint-disable-next-line no-unused-vars -- express identifies an error handler by its arity
  app.use((err, _req, res, _next) => {
    logError(null, 'unhandled', errText(err));
    res.status(500).json({ ok: false, error: errText(err) });
  });

  return app;
}

/** Only listen when started as a program, so a test can mount the app without a port. */
const startedDirectly = (() => {
  if (!process.argv[1]) return false;
  try {
    return fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();

if (startedDirectly) {
  const app = createApp();
  const server = app.listen(port(), () => {
    log(null, 'listening', { port: port(), dry_run: dryRun(), env_missing: envMissing() });

    /**
     * Anything the last process was in the middle of (22 Sep 2026).
     *
     * After listening rather than before it, so a slow n8n cannot keep the
     * service from answering /health — and the reports it sends are the same
     * two every other repair sends.
     */
    void recover().catch((e) => logError(null, 'recover.error', errText(e)));
    void prepared.resumeApplied().catch((e) => logError(null, 'prepared.resume.error', errText(e)));
    void codeRepair.recoverCode().catch((e) => logError(null, 'code.recover.error', errText(e)));
  });

  /**
   * A repair runs for up to ten minutes after its request has been answered, so
   * a shutdown stops taking new work and lets what is running finish rather
   * than killing a half-made repair and reporting nothing about it.
   */
  const shutdown = (signal) => {
    log(null, 'shutdown', { signal, busy: busy() });
    server.close(() => {
      const wait = setInterval(() => {
        if (busy() === 0) {
          clearInterval(wait);
          log(null, 'shutdown.done');
          process.exit(0);
        }
      }, 1000);
      // Render sends SIGKILL eventually; this is the honest best effort.
      setTimeout(() => {
        logError(null, 'shutdown.forced', { still_running: busy() });
        process.exit(0);
      }, 60_000).unref();
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  process.on('unhandledRejection', (e) => logError(null, 'unhandledRejection', errText(e)));
  process.on('uncaughtException', (e) => logError(null, 'uncaughtException', errText(e)));
}
