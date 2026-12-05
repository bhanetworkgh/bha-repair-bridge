import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  heldRepair,
  parseRequest,
  pathProblems,
  readAnswer,
  repairCode,
  repairIdFor,
  waitForCi,
  waitForDeploy,
  workflowIdFor,
} from '../src/codeRepair.js';

const body = {
  repo: 'genie',
  incident_id: 'INC-GENIE.TOOLING-099',
  request_id: 'req-1',
  error_class: 'TOOL_RUNTIME',
  component: 'n8n_workflow_preview',
  message: "TypeError: Cannot read properties of undefined (reading 'map')",
  fingerprint: 'tool_runtime|n8n_workflow_preview|typeerror: cannot read properties of undefined',
  fingerprint_hash: 'abcdef123456',
};

test('a request names the repo, the incident and the fault', () => {
  const r = parseRequest(body);
  assert.equal(r.repo, 'genie');
  assert.equal(workflowIdFor('genie', r.fingerprint_hash), 'github:bhanetworkgh/genie#abcdef123456');
  assert.match(repairIdFor(r), /^REP-GENIE-abcdef123456-[0-9a-f]{6}$/);
  assert.throws(() => parseRequest({ ...body, repo: 'dashboard' }), /repo must be one of genie/);
  assert.throws(() => parseRequest({ ...body, message: '' }), /message is required/);
});

test('a fault repaired in the last 7 days and not put back is not tried again', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  const repairs = (at, outcome = 'repaired', reverted = false) => ({ ok: true, repairs: [{ repair_id: 'REP-1', at, outcome, reverted }] });
  assert.ok(heldRepair(repairs('2026-12-03T12:00:00Z'), now));
  assert.equal(heldRepair(repairs('2026-11-20T12:00:00Z'), now), null);
  assert.equal(heldRepair(repairs('2026-12-03T12:00:00Z', 'repaired', true), now), null);
  assert.equal(heldRepair(repairs('2026-12-03T12:00:00Z', 'not_repaired'), now), null);
  assert.equal(heldRepair({ ok: false }, now), null);
});

test('a fix may touch src/ and test/ only, never package or env files', () => {
  assert.deepEqual(pathProblems(['src/a.ts', 'test/a.test.ts']), []);
  assert.deepEqual(pathProblems(['package.json', 'src/x/.env', 'scripts/a.sh', 'src/ok.ts']), ['package.json', 'src/x/.env', 'scripts/a.sh']);
});

test("Claude's answer is read from the last JSON object", () => {
  assert.deepEqual(readAnswer('I fixed it.\n```json\n{"fixed": true, "root_cause": "x"}\n```'), { fixed: true, root_cause: 'x' });
  assert.deepEqual(readAnswer('Not a code bug. {"fixed": false, "human_action": "top up credit"}'), { fixed: false, human_action: 'top up credit' });
  assert.equal(readAnswer('no json here'), null);
});

test('CI: green only when every run on the commit passed', async () => {
  const realFetch = globalThis.fetch;
  const answers = [
    { workflow_runs: [] },
    { workflow_runs: [{ head_sha: 's1', status: 'in_progress' }] },
    { workflow_runs: [{ head_sha: 's1', status: 'completed', conclusion: 'success', html_url: 'https://ci/1' }] },
  ];
  globalThis.fetch = async () => new Response(JSON.stringify(answers.shift() ?? answers.at(-1)), { status: 200 });
  try {
    assert.deepEqual(await waitForCi('t', 'o/r', 's1', { timeoutMs: 5000, poll: 1 }), { ok: true, conclusion: 'success', url: 'https://ci/1' });
    globalThis.fetch = async () => new Response(JSON.stringify({ workflow_runs: [{ head_sha: 's1', status: 'completed', conclusion: 'failure', html_url: 'https://ci/2' }] }), { status: 200 });
    assert.deepEqual(await waitForCi('t', 'o/r', 's1', { timeoutMs: 5000, poll: 1 }), { ok: false, conclusion: 'failure', url: 'https://ci/2' });
    globalThis.fetch = async () => new Response('{}', { status: 403 });
    assert.equal((await waitForCi('t', 'o/r', 's1', { timeoutMs: 5000, poll: 1 })).conclusion, 'unreadable');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('deploy: live only when Genie reports the commit', async () => {
  const realFetch = globalThis.fetch;
  const seen = ['old', 'old', 'new'];
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, commit: seen.shift() ?? 'new' }), { status: 200 });
  try {
    assert.deepEqual(await waitForDeploy('https://g/health', 'new', { timeoutMs: 5000, poll: 1 }), { live: true, commit: 'new' });
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, commit: 'old' }), { status: 200 });
    assert.deepEqual(await waitForDeploy('https://g/health', 'new', { timeoutMs: 30, poll: 5 }), { live: false, commit: 'old' });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('without the push token the repair is reported as skipped to both places, naming the variable', async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  process.env.DASHBOARD_URL = 'https://dash.test';
  process.env.DASHBOARD_INBOUND_KEY = 'k';
  process.env.GENIE_URL = 'https://genie.test';
  delete process.env.GENIE_REPO_PUSH_TOKEN;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
    if (String(url).includes('/api/engine/repairs')) return new Response(JSON.stringify({ repairs: [] }), { status: 200 });
    return new Response('{"ok":true}', { status: 200 });
  };
  try {
    const request = parseRequest(body);
    await repairCode({ request, repairId: repairIdFor(request), startedAt: new Date().toISOString() });
    const dash = calls.find((c) => c.url === 'https://dash.test/api/engine/repair');
    const genie = calls.find((c) => c.url === 'https://genie.test/api/genie/repair-result');
    const decoded = JSON.parse(Buffer.from(dash.body.body_b64, 'base64').toString('utf8'));
    assert.equal(decoded.outcome, 'skipped');
    assert.equal(decoded.workflow.id, 'github:bhanetworkgh/genie#abcdef123456');
    assert.equal(decoded.execution_id, 'req-1');
    assert.match(decoded.human_action, /GENIE_REPO_PUSH_TOKEN/);
    assert.equal(genie.body.outcome, 'skipped');
    assert.equal(genie.body.incident_id, 'INC-GENIE.TOOLING-099');
  } finally {
    globalThis.fetch = realFetch;
  }
});
