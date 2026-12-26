/**
 * Repairs of Genie's own code (5 Dec 2026, Destiny).
 *
 * Genie is a TypeScript service in GitHub, not an n8n workflow, so a bug in it
 * was fixed by nobody: the old coding helper inside Genie was removed on 17 Nov,
 * and this bridge only knew how to edit n8n. Now Genie sends an incident it
 * classifies as a bug in its own code (a TypeError, "is not a function", a value
 * that would not parse) to POST /fix-code, and this file does the rest:
 *
 *   1. Refuse a fingerprint already repaired in the last 7 days: the fix did not
 *      hold, and a second machine edit is not the answer. A person is asked.
 *   2. Clone the repo shallow, install without build scripts, and run Claude Code
 *      in it with the incident. It writes a failing test first, then the fix.
 *      It never commits or pushes; it is never given the GitHub token.
 *   3. Check what it changed: nothing outside src/ and test/, no package files.
 *   4. Commit as Destiny (BHA's commit rule) and push to self-heal/<repair id>.
 *      Genie's own CI builds and runs every test on GitHub's machines, which keeps
 *      the heavy work off this starter instance.
 *   5. Only on a green run is the same commit pushed to master. Render then
 *      deploys it on its own. If master moved, the branch is rebased and proved
 *      again, once.
 *   6. Wait for Genie's /health to report the new commit. If it never goes live,
 *      the commit is reverted on master and the repair is reported as not done.
 *   7. Report twice, always: the dashboard's Repairs tab, and Genie's
 *      /api/genie/repair-result, which posts in #bha-self-healing and closes the
 *      incident as self-healed when it was repaired.
 *
 * From 26 December, POST /propose-code is the same repair stopped after step 4's commit: the fix is pushed to
 * self-heal/fp-<fingerprint> and nothing else happens. No CI is waited for, master is never touched and nothing is
 * deployed; a person reads the branch and merges it. Genie uses it while its autonomy level (L0) does not let it
 * start a deploy. It is a separate route so that a bridge without it answers 404 and never pushes.
 *
 * GENIE_REPO_PUSH_TOKEN is a GitHub token with contents write and actions read on
 * bhanetworkgh/genie. Without it every request is reported as skipped, naming
 * the variable, so the gap is visible rather than silent.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dryRun, env } from './config.js';
import { runClaude } from './claude.js';
import { pastRepairs } from './history.js';
import { errText, log, logError } from './log.js';
import * as queue from './queue.js';
import { stateDir } from './state.js';

export const REPOS = {
  genie: {
    slug: 'bhanetworkgh/genie',
    branch: 'master',
    tokenVar: 'GENIE_REPO_PUSH_TOKEN',
    healthUrl: () => `${(env('GENIE_URL') || 'https://genie-v3-migration-u82u.onrender.com').replace(/\/+$/, '')}/health`,
    resultUrl: () => `${(env('GENIE_URL') || 'https://genie-v3-migration-u82u.onrender.com').replace(/\/+$/, '')}/api/genie/repair-result`,
  },
};

const AUTHOR = { name: 'Destiny Arupi', email: 'destiny@arupra.ai' };
const ALLOWED_PATHS = /^(src|test)\//;
const FORBIDDEN_FILES = /(^|\/)(package(-lock)?\.json|\.env.*|tsconfig.*\.json)$/;
const HELD_DAYS = 7;
const ms = (name, fallback) => {
  const n = Number(env(name));
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const ciTimeoutMs = () => ms('CODE_REPAIR_CI_TIMEOUT_MS', 25 * 60_000);
const deployTimeoutMs = () => ms('CODE_REPAIR_DEPLOY_TIMEOUT_MS', 25 * 60_000);
const claudeTimeoutMs = () => ms('CODE_REPAIR_TIMEOUT_MS', 15 * 60_000);
const pollMs = () => ms('CODE_REPAIR_POLL_MS', 20_000);

export class CodeRequestError extends Error {
  constructor(message, status = 422) {
    super(message);
    this.status = status;
  }
}

const str = (v, max = 4000) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

export function workflowIdFor(repo, fingerprintHash) {
  return `github:${REPOS[repo].slug}#${fingerprintHash}`;
}

export function repairIdFor(request) {
  const tail = createHash('sha256').update(`${request.incident_id}|${request.request_id}`).digest('hex').slice(0, 6);
  return `REP-GENIE-${request.fingerprint_hash}-${tail}`;
}

/** Validates a /fix-code body. */
export function parseRequest(body) {
  const repo = str(body?.repo, 40);
  if (!repo || !REPOS[repo]) throw new CodeRequestError(`repo must be one of ${Object.keys(REPOS).join(', ')}.`);
  const out = {
    repo,
    incident_id: str(body?.incident_id, 120),
    request_id: str(body?.request_id, 120),
    error_class: str(body?.error_class, 60),
    component: str(body?.component, 200),
    message: str(body?.message, 4000),
    fingerprint: str(body?.fingerprint, 1100),
    fingerprint_hash: str(body?.fingerprint_hash, 40),
    summary: str(body?.summary, 600),
  };
  for (const k of ['incident_id', 'request_id', 'component', 'message', 'fingerprint']) {
    if (!out[k]) throw new CodeRequestError(`${k} is required.`);
  }
  if (!out.fingerprint_hash || !/^[0-9a-f]{6,40}$/.test(out.fingerprint_hash)) {
    out.fingerprint_hash = createHash('sha256').update(out.fingerprint).digest('hex').slice(0, 12);
  }
  return out;
}

/** A repair of the same fault that is still standing, within the window, means the fix did not hold. */
export function heldRepair(history, now = Date.now()) {
  if (!history?.ok) return null;
  return (
    history.repairs.find((r) => r.outcome === 'repaired' && !r.reverted && r.at && now - Date.parse(r.at) < HELD_DAYS * 86_400_000) ?? null
  );
}

/** Files a fix may touch: src/ and test/, never package or env files. */
export function pathProblems(files) {
  return files.filter((f) => !ALLOWED_PATHS.test(f) || FORBIDDEN_FILES.test(f));
}

/** The JSON object at the end of Claude's answer. */
export function readAnswer(text) {
  const s = String(text ?? '');
  const fenced = [...s.matchAll(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/g)].map((m) => m[1]);
  const candidates = fenced.length ? fenced.reverse() : [];
  const last = s.lastIndexOf('{');
  if (last >= 0) {
    // Walk back to the outermost brace that parses.
    for (let i = last; i >= 0; i = s.lastIndexOf('{', i - 1)) {
      candidates.push(s.slice(i, s.lastIndexOf('}') + 1));
      if (i === 0) break;
    }
  }
  for (const c of candidates) {
    try {
      const o = JSON.parse(c);
      if (o && typeof o === 'object' && 'fixed' in o) return o;
    } catch {
      /* try the next */
    }
  }
  return null;
}

export function promptFor(request, { repairId }) {
  return `You are fixing a bug in Genie, BHA's Slack and web agent: a TypeScript (ESM, Node) service in this repository. Tests are vitest, in test/.

An incident was opened on a real production request:
- Incident: ${request.incident_id}
- Repair id: ${repairId}
- Request id: ${request.request_id}
- Error class: ${request.error_class ?? '(not given)'}
- Failed component (a tool name or "agent-orchestrator"): ${request.component}
- Error: ${request.message}
- Summary: ${request.summary ?? '(none)'}

What to do, in order:
1. Find the code path that produced this error. Search for the component name and the words of the error. Read enough to understand the cause, not just the line that threw.
2. Decide whether it is a bug in this repository's code. If the cause is outside the code (a provider out of credit, a network failure, a timeout, a missing key or setting, another service answering badly) do NOT change anything: answer fixed false and say what a person must do.
3. If it is a code bug: first add a vitest test under test/ that reproduces it, and run it to see it fail: npx vitest run test/<your file>.test.ts
4. Fix the root cause with the smallest change that makes the error impossible, not one that hides it. Never swallow the error silently, never delete or weaken an existing test, never add a dependency.
5. Run your test again and the existing tests for the files you touched (npx vitest run test/<related>.test.ts). Do not run the whole suite or the TypeScript build: CI runs both after you, and this machine is small.
6. Change only files under src/ and test/. Never edit package.json, the lockfile, tsconfig or any env file. Do not run git commit, git push or anything else that writes to git: the bridge commits your change itself.

End your answer with one JSON object and nothing after it:
{"fixed": true|false, "root_cause": "one or two plain sentences", "change_summary": "what you changed, in plain words", "test_file": "test/... or null", "human_action": "what a person must do, or null when fixed"}
`;
}

/* ----------------------------------------------------------------- shell */

function run(cmd, args, { cwd, timeoutMs = 600_000, extraEnv = {}, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024, env: { PATH: process.env.PATH, HOME: process.env.HOME ?? '/tmp', LANG: 'C.UTF-8', GIT_TERMINAL_PROMPT: '0', ...extraEnv } },
      (error, stdout, stderr) => resolve({ ok: !error, code: error?.code ?? 0, stdout: String(stdout), stderr: String(stderr), error: error ? errText(error) : null }),
    );
    if (input !== undefined) child.stdin?.end(input);
  });
}

function authHeader(token) {
  return `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
}

/** git with the token as a header for one command only: it is never written into .git/config. */
function gitAuthed(token, args, opts) {
  return run('git', ['-c', `http.extraHeader=${authHeader(token)}`, ...args], opts);
}

async function github(token, pathAndQuery, { method = 'GET', body } = {}) {
  const res = await fetch(`https://api.github.com${pathAndQuery}`, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { ok: res.ok, status: res.status, json, text: text.slice(0, 500) };
}

const sleep = (t) => new Promise((r) => setTimeout(r, t));

/** Waits for the CI run on this commit. */
export async function waitForCi(token, slug, sha, { timeoutMs = ciTimeoutMs(), poll = pollMs() } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastSeen = null;
  while (Date.now() < deadline) {
    const r = await github(token, `/repos/${slug}/actions/runs?head_sha=${sha}&per_page=10`);
    if (!r.ok) {
      if (r.status === 401 || r.status === 403 || r.status === 404) return { ok: false, conclusion: 'unreadable', error: `GitHub answered ${r.status} reading the CI run: the token needs Actions read on ${slug}.` };
    } else {
      const runs = (r.json?.workflow_runs ?? []).filter((w) => w.head_sha === sha);
      if (runs.length) {
        lastSeen = runs[0];
        if (runs.every((w) => w.status === 'completed')) {
          const failed = runs.find((w) => w.conclusion !== 'success');
          return failed ? { ok: false, conclusion: failed.conclusion, url: failed.html_url } : { ok: true, conclusion: 'success', url: runs[0].html_url };
        }
      }
    }
    await sleep(poll);
  }
  return { ok: false, conclusion: 'timed_out', url: lastSeen?.html_url ?? null, error: lastSeen ? 'CI did not finish in time' : 'no CI run started for the commit' };
}

/** Waits for Genie's /health to report the commit. */
export async function waitForDeploy(healthUrl, sha, { timeoutMs = deployTimeoutMs(), poll = pollMs() } = {}) {
  const deadline = Date.now() + timeoutMs;
  let seen = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(15_000) });
      const body = await res.json().catch(() => null);
      seen = body?.commit ?? null;
      if (res.ok && seen && seen === sha) return { live: true, commit: seen };
    } catch {
      /* the service may be restarting; keep looking */
    }
    await sleep(poll);
  }
  return { live: false, commit: seen };
}

/* -------------------------------------------------------------- reporting */

async function postJson(url, key, body, label, repairId) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-dashboard-key': key }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
      const text = await res.text();
      if (res.ok) {
        log(repairId, `code.report.${label}.sent`, { status: res.status, attempt, answer: text.slice(0, 300) });
        return { ok: true };
      }
      logError(repairId, `code.report.${label}.refused`, { status: res.status, attempt, body: text.slice(0, 400) });
    } catch (e) {
      logError(repairId, `code.report.${label}.failed`, { attempt, error: errText(e) });
    }
    await sleep(attempt * 2000);
  }
  return { ok: false };
}

/** Both reports: the dashboard's Repairs tab, and Genie, which posts in #bha-self-healing and closes the incident. */
export async function reportCode({ request, repairId, startedAt, outcome, rootCause, changeSummary, humanAction = null, versionBefore = null, sha = null, ciUrl = null, files = [], autoReverted = false, model = null }) {
  const cfg = REPOS[request.repo];
  const key = env('DASHBOARD_INBOUND_KEY');
  const finishedAt = new Date().toISOString();
  const commitUrl = sha ? `https://github.com/${cfg.slug}/commit/${sha}` : null;
  const durationMs = Date.now() - Date.parse(startedAt);
  const dashboardBody = {
    repair_id: repairId,
    outcome,
    workflow: { id: workflowIdFor(request.repo, request.fingerprint_hash), name: `Genie (code): ${request.component}` },
    failed_node: request.component,
    error_class: request.error_class,
    error_message: request.message,
    execution_id: request.request_id,
    root_cause: rootCause,
    change_summary: changeSummary,
    nodes_changed: files,
    human_action: humanAction,
    version_before: versionBefore,
    version_after: sha,
    duration_ms: durationMs,
    report_channel: null,
    started_at: startedAt,
    finished_at: finishedAt,
    payload: { ...request, kind: 'code', commit_url: commitUrl, ci_url: ciUrl },
    workflow_before: null,
    dry_run: dryRun(),
    verification: outcome === 'repaired' ? 'ci_and_deploy' : null,
    verified_by: ciUrl ? [ciUrl] : [],
    auto_reverted: autoReverted,
    ...(model ? { model } : {}),
  };
  const base = env('DASHBOARD_URL');
  const results = { dashboard: { ok: false }, genie: { ok: false } };
  if (base && key) {
    results.dashboard = await postJson(`${base.replace(/\/+$/, '')}/api/engine/repair`, key, { body_b64: Buffer.from(JSON.stringify(dashboardBody), 'utf8').toString('base64') }, 'dashboard', repairId);
  } else {
    logError(repairId, 'code.report.dashboard.unconfigured', dashboardBody);
  }
  if (key) {
    results.genie = await postJson(cfg.resultUrl(), key, {
      repair_id: repairId,
      incident_id: request.incident_id,
      outcome,
      root_cause: rootCause,
      change_summary: changeSummary,
      human_action: humanAction,
      commit_sha: sha,
      commit_url: commitUrl,
      ci_url: ciUrl,
      files_changed: files,
      auto_reverted: autoReverted,
      duration_ms: durationMs,
    }, 'genie', repairId);
  }
  if (!results.dashboard.ok || !results.genie.ok) logError(repairId, 'code.report.undelivered', { dashboard: results.dashboard.ok, genie: results.genie.ok, body: dashboardBody });
  return results;
}

/* ------------------------------------------------------- interrupted runs */

const codeStateDir = () => path.join(stateDir(), 'code');

async function markRunning(record) {
  await mkdir(codeStateDir(), { recursive: true });
  await writeFile(path.join(codeStateDir(), `${encodeURIComponent(record.repairId)}.json`), JSON.stringify(record));
}

async function clearRunning(repairId) {
  await rm(path.join(codeStateDir(), `${encodeURIComponent(repairId)}.json`), { force: true });
}

/** A code repair the last process did not finish is reported as an error, never forgotten. */
export async function recoverCode() {
  let names = [];
  try {
    names = await readdir(codeStateDir());
  } catch {
    return;
  }
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const file = path.join(codeStateDir(), name);
    try {
      const rec = JSON.parse(await readFile(file, 'utf8'));
      await reportCode({ ...rec, outcome: 'error', rootCause: 'The repair bridge restarted in the middle of this repair, so it did not finish.', changeSummary: rec.pushedMaster ? `The fix ${rec.sha} had already reached master; check it went live.` : 'Nothing reached master.', humanAction: 'Look at the incident by hand, or wait for it to happen again: the next one is sent to the bridge again.', sha: rec.sha ?? null });
    } catch (e) {
      logError(null, 'code.recover.failed', { file: name, error: errText(e) });
    }
    await rm(file, { force: true });
  }
}

const compareUrl = (cfg, branch) => `https://github.com/${cfg.slug}/compare/${cfg.branch}...${branch}`;

/* -------------------------------------------------------------- the repair */

export function accept(body, { propose = false } = {}) {
  const request = parseRequest(body);
  const repairId = repairIdFor(request);
  const workflowId = workflowIdFor(request.repo, request.fingerprint_hash);
  const startedAt = new Date().toISOString();
  const held = queue.heldBy(workflowId);
  if (held) {
    log(repairId, 'code.skipped.busy', { already: held });
    return { repair_id: held.repair_id, accepted: true, skipped: true, reason: `the same fault is already ${held.state} as ${held.repair_id}` };
  }
  const { position } = queue.enqueue({ repairId, workflowId, job: () => repairCode({ request, repairId, startedAt, propose }) });
  log(repairId, 'code.accepted', { incident: request.incident_id, component: request.component, position });
  return { repair_id: repairId, accepted: true, skipped: false, queue_position: position };
}

export async function repairCode({ request, repairId, startedAt, propose = false }) {
  const cfg = REPOS[request.repo];
  const base = { request, repairId, startedAt };
  const token = env(cfg.tokenVar);

  const history = await pastRepairs(workflowIdFor(request.repo, request.fingerprint_hash));
  const held = heldRepair(history);
  if (held) {
    return reportCode({ ...base, outcome: 'needs_human', rootCause: `This fault was repaired on ${held.at} (${held.repair_id}) and has happened again, so that fix did not hold. Cause then: ${held.root_cause || 'not recorded'}`, changeSummary: 'Nothing was changed: a second machine edit of the same fault is not tried.', humanAction: `Read ${held.repair_id} on the dashboard's Repairs tab and the new incident ${request.incident_id}, and fix it by hand.` });
  }
  if (!token) {
    return reportCode({ ...base, outcome: 'skipped', rootCause: `${cfg.tokenVar} is not set on the repair bridge, so it cannot push a fix to ${cfg.slug}.`, changeSummary: 'Nothing was read or changed.', humanAction: `Create a GitHub token with Contents read and write and Actions read on ${cfg.slug}, and set it as ${cfg.tokenVar} on the bha-repair-bridge service in Render.` });
  }

  // One proposal per fault: while its branch is there, a person has not dealt with it yet.
  const proposalBranch = `self-heal/fp-${request.fingerprint_hash}`;
  if (propose) {
    const waiting = await github(token, `/repos/${cfg.slug}/git/ref/heads/${proposalBranch}`);
    if (waiting.ok) {
      return reportCode({ ...base, outcome: 'skipped', rootCause: `A fix for this fault is already proposed on ${proposalBranch} and has not been merged or deleted.`, changeSummary: 'Nothing was read or changed.', humanAction: `Merge or delete ${proposalBranch}: ${compareUrl(cfg, proposalBranch)}` });
    }
  }

  const dir = await mkdtemp(path.join(tmpdir(), 'genie-repair-'));
  const record = { ...base, sha: null, pushedMaster: false };
  await markRunning(record);
  try {
    const cloned = await gitAuthed(token, ['clone', '--depth', '20', '--branch', cfg.branch, `https://github.com/${cfg.slug}.git`, dir], { timeoutMs: 300_000 });
    if (!cloned.ok) return await reportCode({ ...base, outcome: 'error', rootCause: `The repository could not be cloned: ${cloned.stderr.slice(-400) || cloned.error}`, changeSummary: 'Nothing was changed.', humanAction: `Check ${cfg.tokenVar} can read ${cfg.slug}.` });
    const before = (await run('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
    await run('git', ['config', 'user.name', AUTHOR.name], { cwd: dir });
    await run('git', ['config', 'user.email', AUTHOR.email], { cwd: dir });

    const installed = await run('npm', ['ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, timeoutMs: 600_000 });
    if (!installed.ok) log(repairId, 'code.install.failed', { stderr: installed.stderr.slice(-400) });

    const claude = await runClaude({
      prompt: promptFor(request, { repairId }),
      cwd: dir,
      timeoutMs: claudeTimeoutMs(),
      tools: 'Bash,Read,Write,Edit,Glob,Grep',
      extraEnv: { NODE_OPTIONS: '--max-old-space-size=320' },
      onLog: (m) => log(repairId, 'code.claude', m),
      // Claude never pushes; a retry on the other provider is safe while nothing is committed.
      canRetry: async () => true,
    });
    const answer = readAnswer(claude.text);
    const status = await run('git', ['status', '--porcelain'], { cwd: dir });
    const files = status.stdout.split('\n').map((l) => l.slice(3).trim()).filter(Boolean).filter((f) => !f.startsWith('node_modules'));

    if (!claude.ok && !files.length) {
      return await reportCode({ ...base, outcome: 'error', rootCause: `Claude Code did not finish: ${String(claude.error ?? 'no answer').slice(0, 600)}`, changeSummary: 'Nothing was changed.', humanAction: 'Look at the incident by hand.', model: claude.model });
    }
    if (!answer?.fixed || !files.length) {
      return await reportCode({ ...base, outcome: answer && answer.fixed === false ? 'needs_human' : 'not_repaired', rootCause: answer?.root_cause ?? 'Claude Code did not say what caused it.', changeSummary: 'Nothing was pushed.', humanAction: answer?.human_action ?? 'Look at the incident by hand.', model: claude.model });
    }
    const bad = pathProblems(files);
    if (bad.length) {
      return await reportCode({ ...base, outcome: 'not_repaired', rootCause: answer.root_cause, changeSummary: `Nothing was pushed: the change touched files a repair may not (${bad.join(', ')}).`, humanAction: 'Read the cause and fix it by hand.', model: claude.model });
    }
    if (dryRun()) {
      return await reportCode({ ...base, outcome: 'not_repaired', rootCause: answer.root_cause, changeSummary: `DRY_RUN is on, so nothing was pushed. It would have changed ${files.join(', ')}: ${answer.change_summary}`, humanAction: 'Turn DRY_RUN off on the bridge to let it push.', files, model: claude.model });
    }

    await run('git', ['add', '-A', '--', 'src', 'test'], { cwd: dir });
    const message = `fix(self-heal): ${String(answer.change_summary ?? 'repair').split('\n')[0].slice(0, 90)}\n\nRepair ${repairId} for ${request.incident_id}.\nCause: ${answer.root_cause ?? 'not given'}\nError: ${request.message.slice(0, 300)}`;
    const committed = await run('git', ['commit', '-m', message], { cwd: dir });
    if (!committed.ok) return await reportCode({ ...base, outcome: 'error', rootCause: answer.root_cause, changeSummary: `The change could not be committed: ${committed.stderr.slice(-300)}`, humanAction: 'Look at the incident by hand.', model: claude.model });

    let sha = (await run('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
    if (propose) {
      // No --force: a branch somebody is already reading is never written over.
      const offered = await gitAuthed(token, ['push', `https://github.com/${cfg.slug}.git`, `HEAD:refs/heads/${proposalBranch}`], { cwd: dir, timeoutMs: 120_000 });
      if (!offered.ok) return await reportCode({ ...base, outcome: 'error', rootCause: answer.root_cause, changeSummary: `The fix could not be pushed to ${proposalBranch}: ${offered.stderr.slice(-300)}`, humanAction: `Check ${cfg.tokenVar} can write to ${cfg.slug}.`, files, model: claude.model });
      log(repairId, 'code.proposed', { branch: proposalBranch, sha });
      return await reportCode({ ...base, outcome: 'needs_human', rootCause: answer.root_cause, changeSummary: `Proposed, not live: ${answer.change_summary}`, humanAction: `Read and merge ${compareUrl(cfg, proposalBranch)}. Only the tests for the files touched were run, by Claude Code; run the whole suite before merging.`, versionBefore: before, sha, files, model: claude.model });
    }

    const branch = `self-heal/${repairId}`;
    let ci = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const pushed = await gitAuthed(token, ['push', '--force', `https://github.com/${cfg.slug}.git`, `HEAD:refs/heads/${branch}`], { cwd: dir, timeoutMs: 120_000 });
      if (!pushed.ok) return await reportCode({ ...base, outcome: 'error', rootCause: answer.root_cause, changeSummary: `The fix could not be pushed to ${branch}: ${pushed.stderr.slice(-300)}`, humanAction: `Check ${cfg.tokenVar} can write to ${cfg.slug}.`, files, model: claude.model });
      log(repairId, 'code.branch.pushed', { branch, sha });
      ci = await waitForCi(token, cfg.slug, sha);
      if (!ci.ok) break;
      const toMaster = await gitAuthed(token, ['push', `https://github.com/${cfg.slug}.git`, `${sha}:refs/heads/${cfg.branch}`], { cwd: dir, timeoutMs: 120_000 });
      if (toMaster.ok) {
        record.sha = sha;
        record.pushedMaster = true;
        await markRunning(record);
        break;
      }
      // master moved since the clone: rebase onto it and prove it again, once.
      log(repairId, 'code.master.moved', { attempt, stderr: toMaster.stderr.slice(-200) });
      if (attempt === 2) return await reportCode({ ...base, outcome: 'not_repaired', rootCause: answer.root_cause, changeSummary: `CI passed but ${cfg.branch} kept moving, so the fix could not be fast-forwarded onto it. It is on ${branch}.`, humanAction: `Merge ${branch} by hand.`, sha, ciUrl: ci.url, files, model: claude.model });
      await gitAuthed(token, ['fetch', '--depth', '20', `https://github.com/${cfg.slug}.git`, cfg.branch], { cwd: dir });
      const rebased = await run('git', ['rebase', 'FETCH_HEAD'], { cwd: dir });
      if (!rebased.ok) return await reportCode({ ...base, outcome: 'not_repaired', rootCause: answer.root_cause, changeSummary: `${cfg.branch} moved and the fix no longer applies cleanly. It is on ${branch}.`, humanAction: `Merge ${branch} by hand.`, files, model: claude.model });
      sha = (await run('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
    }
    if (!ci?.ok) {
      await gitAuthed(token, ['push', `https://github.com/${cfg.slug}.git`, `:refs/heads/${branch}`], { cwd: dir });
      return await reportCode({ ...base, outcome: 'not_repaired', rootCause: answer.root_cause, changeSummary: `The fix did not pass CI (${ci?.conclusion ?? 'unknown'}), so it was not pushed to ${cfg.branch}. ${answer.change_summary}`, humanAction: ci?.error ?? 'Read the failed CI run and fix it by hand.', sha, ciUrl: ci?.url ?? null, files, model: claude.model });
    }
    await gitAuthed(token, ['push', `https://github.com/${cfg.slug}.git`, `:refs/heads/${branch}`], { cwd: dir });

    const deploy = await waitForDeploy(cfg.healthUrl(), sha);
    if (!deploy.live) {
      const reverted = await run('git', ['revert', '--no-edit', sha], { cwd: dir });
      const back = reverted.ok ? await gitAuthed(token, ['push', `https://github.com/${cfg.slug}.git`, `HEAD:refs/heads/${cfg.branch}`], { cwd: dir, timeoutMs: 120_000 }) : reverted;
      return await reportCode({ ...base, outcome: 'not_repaired', rootCause: answer.root_cause, changeSummary: `The fix passed CI and reached ${cfg.branch}, but Genie did not go live on it in time (it still reports ${deploy.commit ?? 'no commit'}). ${back.ok ? 'It was reverted.' : `The revert failed: ${String(back.stderr ?? back.error).slice(-200)}`}`, humanAction: back.ok ? 'Look at the Render deploy log for Genie, then at the incident.' : `Revert ${sha} on ${cfg.branch} by hand and check the Render deploy.`, versionBefore: before, sha, ciUrl: ci.url, files, autoReverted: back.ok, model: claude.model });
    }

    return await reportCode({ ...base, outcome: 'repaired', rootCause: answer.root_cause, changeSummary: answer.change_summary, versionBefore: before, sha, ciUrl: ci.url, files, model: claude.model });
  } catch (e) {
    logError(repairId, 'code.error', errText(e));
    return reportCode({ ...base, outcome: 'error', rootCause: `The repair bridge failed: ${errText(e)}`, changeSummary: record.pushedMaster ? `The fix ${record.sha} had reached ${cfg.branch}.` : 'Nothing reached master.', humanAction: 'Look at the incident by hand.', sha: record.sha });
  } finally {
    await clearRunning(repairId).catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/* ------------------------------------------------------------ token check */

let lastCheck = null;

/**
 * GET /health?code=1 (5 Dec 2026): proves GENIE_REPO_PUSH_TOKEN can do the three things a code repair needs,
 * without waiting for a real bug. Reads the repo, reads its CI runs, and writes by creating a branch
 * `token-check/<ms>` on master's commit and deleting it again (outside self-heal/**, so no CI run starts).
 * At most once every ten minutes; between, the last answer is returned.
 */
export async function checkToken(repo = 'genie', { now = Date.now() } = {}) {
  if (lastCheck && now - lastCheck.at < 600_000) return { ...lastCheck.result, cached: true };
  const cfg = REPOS[repo];
  const token = env(cfg.tokenVar);
  const result = { token_set: Boolean(token), repo: cfg.slug, repo_read: false, actions_read: false, branch_write: false, errors: [] };
  if (!token) {
    result.errors.push(`${cfg.tokenVar} is not set`);
  } else {
    const ref = await github(token, `/repos/${cfg.slug}/git/ref/heads/${cfg.branch}`);
    result.repo_read = ref.ok;
    if (!ref.ok) result.errors.push(`reading ${cfg.branch}: GitHub answered ${ref.status} ${ref.text}`);
    const runs = await github(token, `/repos/${cfg.slug}/actions/runs?per_page=1`);
    result.actions_read = runs.ok;
    if (!runs.ok) result.errors.push(`reading CI runs: GitHub answered ${runs.status} ${runs.text}`);
    const sha = ref.json?.object?.sha;
    if (sha) {
      const name = `token-check/${now}`;
      const made = await github(token, `/repos/${cfg.slug}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${name}`, sha } });
      result.branch_write = made.ok;
      if (!made.ok) result.errors.push(`creating a branch: GitHub answered ${made.status} ${made.text}`);
      else {
        const gone = await github(token, `/repos/${cfg.slug}/git/refs/heads/${name}`, { method: 'DELETE' });
        if (!gone.ok) result.errors.push(`deleting ${name}: GitHub answered ${gone.status}; delete it by hand`);
      }
    }
  }
  result.ready = result.repo_read && result.actions_read && result.branch_write;
  result.checked_at = new Date(now).toISOString();
  lastCheck = { at: now, result };
  log(null, 'code.token_check', result);
  return result;
}
