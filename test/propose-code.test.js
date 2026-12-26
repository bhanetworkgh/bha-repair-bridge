/** /propose-code end to end against a local repository: the fix lands on a branch and master is never moved. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseRequest, repairCode, repairIdFor } from '../src/codeRepair.js';

const body = {
  repo: 'genie',
  incident_id: 'INC-GENIE.FRONTDOOR-900',
  request_id: 'req-9',
  error_class: 'AGENT_RUNTIME',
  component: 'agent-orchestrator',
  message: 'Unknown tool: none',
  fingerprint: 'agent_runtime|agent-orchestrator|unknown tool: none',
  fingerprint_hash: 'abcdef654321',
};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

test('a proposed fix is pushed to its own branch, reported for a person, and master does not move', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'propose-'));
  const origin = path.join(home, 'origin.git');
  const seed = path.join(home, 'seed');
  git(home, 'init', '-q', '--bare', '-b', 'master', origin);
  git(home, 'clone', '-q', origin, seed);
  await mkdir(path.join(seed, 'src'));
  await writeFile(path.join(seed, 'src', 'a.ts'), 'export {};\n');
  await mkdir(path.join(seed, 'test'));
  await writeFile(path.join(seed, 'test', 'a.test.ts'), 'export {};\n');
  git(seed, 'add', '-A');
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'seed');
  git(seed, 'push', '-q', 'origin', 'HEAD:master');
  const master = git(origin, 'rev-parse', 'master');
  await writeFile(path.join(home, '.gitconfig'), `[url "file://${origin}"]\n\tinsteadOf = https://github.com/bhanetworkgh/genie.git\n`);

  const claude = path.join(home, 'claude');
  const answer = JSON.stringify({ fixed: true, root_cause: 'the planner named no tool', change_summary: 'refuse an empty tool name' });
  await writeFile(claude, `#!/bin/sh\ncat > /dev/null\necho 'export const fixed = 1;' > src/a.ts\ncat <<'ENVELOPE'\n${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: answer })}\nENVELOPE\n`);
  await chmod(claude, 0o755);

  const saved = { ...process.env };
  const realFetch = globalThis.fetch;
  Object.assign(process.env, { HOME: home, CLAUDE_BIN: claude, CLAUDE_BACKUP_BIN: claude, BHA_PRIMARY_PROVIDER: 'openrouter', DASHBOARD_URL: 'https://dash.test', DASHBOARD_INBOUND_KEY: 'k', GENIE_URL: 'https://genie.test', GENIE_REPO_PUSH_TOKEN: 't', STATE_DIR: path.join(home, 'state') });
  const reports = [];
  let proposed = false;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('api.github.com')) return new Response('{}', { status: proposed ? 200 : 404 });
    if (u.startsWith('https://genie.test/api/genie/repair-result')) reports.push(JSON.parse(init.body));
    if (u.includes('/api/engine/repairs')) return new Response(JSON.stringify({ repairs: [] }), { status: 200 });
    return new Response('{"ok":true}', { status: 200 });
  };
  try {
    const request = parseRequest(body);
    await repairCode({ request, repairId: repairIdFor(request), startedAt: new Date().toISOString(), propose: true });
    assert.equal(git(origin, 'rev-parse', 'master'), master);
    assert.equal(git(origin, 'show', 'self-heal/fp-abcdef654321:src/a.ts'), 'export const fixed = 1;');
    assert.equal(reports[0].outcome, 'needs_human');
    assert.match(reports[0].human_action, /compare\/master\.\.\.self-heal\/fp-abcdef654321/);
    assert.match(reports[0].commit_url, /\/commit\/[0-9a-f]{40}$/);

    proposed = true;
    await repairCode({ request, repairId: repairIdFor(request), startedAt: new Date().toISOString(), propose: true });
    assert.equal(reports[1].outcome, 'skipped');
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});
