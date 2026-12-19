'use strict';
/* improve.js -- the tornado's self-improve loop.
 *
 *   1. log:     every failed hand or job step is appended to failures.jsonl
 *   2. propose: failures are grouped by signature; known signatures get a concrete
 *               fix proposal, unknown ones get a context bundle for an agent to fix
 *   3. gate:    a proposed patch counts as done ONLY if it applies to a clean copy
 *               of the repo and the test command passes there. Verdicts go to
 *               improvements.jsonl. Nothing is ever applied to the live tree here.
 *
 * Usage:
 *   node tools/improve.js log <module> <hand> <message>
 *   node tools/improve.js propose
 *   node tools/improve.js gate <patch-file> [--test "npm test"]
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const STATE = () => process.env.TORNADO_STATE_DIR || path.join(ROOT, '.tornado');

function stateFile(name) {
  fs.mkdirSync(STATE(), { recursive: true });
  return path.join(STATE(), name);
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

/* A failure's signature: module, hand, and the message with numbers and paths blanked,
 * so "timed out after 120s" and "timed out after 248s" group together. */
function signature(f) {
  const msg = String(f.message || '').replace(/\/[^\s'"]+/g, '<path>').replace(/\d+(\.\d+)?/g, 'N').slice(0, 160);
  return `${f.module || '?'}/${f.hand || '?'}: ${msg}`;
}

function logFailure({ module, hand, message, input }) {
  const rec = { at: new Date().toISOString(), module, hand, message: String(message || '').slice(0, 2000), input: input || null };
  fs.appendFileSync(stateFile('failures.jsonl'), JSON.stringify(rec) + '\n');
  return rec;
}

/* Known failure shapes and the fix each one calls for. */
const RULES = [
  { test: /timed out after/i, fix: 'Raise the hand timeout or scale it with input size (see transcribe: 4x media length + 120 s). Check the run was not competing for CPU.' },
  { test: /401|unauthori[sz]ed|FREELLMAPI_KEY/i, fix: 'The model key is missing or wrong. Set it in the environment (never a file); the scripted fallback runs meanwhile.' },
  { test: /ENOENT|no such file/i, fix: 'An input or binary path does not exist. Check the config paths (~ is expanded) and the job inputs; preflight should catch this.' },
  { test: /sign[- ]?in|login|403|forbidden/i, fix: 'The source needs a sign-in or is private. That is the user\'s step: write it to blockers.md at once.' },
  { test: /CascadeClassifier|cv2/i, fix: 'OpenCV API mismatch: keep opencv-python-headless < 5.' },
  { test: /JSON/i, fix: 'A hand printed something other than one JSON line on stdout. Send logs to stderr.' },
];

function proposals() {
  const groups = new Map();
  for (const f of readJsonl(stateFile('failures.jsonl'))) {
    const sig = signature(f);
    const g = groups.get(sig) || { signature: sig, count: 0, last: null, examples: [] };
    g.count += 1; g.last = f.at;
    if (g.examples.length < 3) g.examples.push(f.message.slice(0, 300));
    groups.set(sig, g);
  }
  const done = new Set(readJsonl(stateFile('improvements.jsonl')).filter(v => v.accepted).map(v => v.signature));
  return [...groups.values()]
    .filter(g => !done.has(g.signature))
    .sort((a, b) => b.count - a.count)
    .map(g => {
      const rule = RULES.find(r => r.test.test(g.examples.join(' ')));
      return { ...g, proposal: rule ? rule.fix : 'No known rule: hand the examples to an agent, ask for a patch plus a test that reproduces the failure, then gate it.', known: !!rule };
    });
}

/* The reviewer gate. Copies the repo (tracked files only) to a temp dir, applies the
 * patch there, runs the tests. Accepted only on a clean apply and exit 0. */
function gate(patchFile, { test = 'npm test --prefix V4.4/agent-tornado', repo = ROOT, signature: sig = null, timeoutMs = 20 * 60 * 1000 } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tornado-gate-'));
  const verdict = { at: new Date().toISOString(), patch: path.resolve(patchFile), signature: sig, accepted: false, reason: '' };
  try {
    const files = spawnSync('git', ['ls-files', '-z'], { cwd: repo, encoding: 'utf8' });
    if (files.status !== 0) throw new Error('not a git repo: ' + repo);
    for (const rel of files.stdout.split('\0').filter(Boolean)) {
      const src = path.join(repo, rel);
      if (!fs.existsSync(src) || fs.statSync(src).isDirectory()) continue;
      fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
      fs.copyFileSync(src, path.join(tmp, rel));
    }
    spawnSync('git', ['init', '-q'], { cwd: tmp });
    const ap = spawnSync('git', ['apply', '--whitespace=nowarn', path.resolve(patchFile)], { cwd: tmp, encoding: 'utf8' });
    if (ap.status !== 0) { verdict.reason = 'patch does not apply: ' + (ap.stderr || '').trim().slice(0, 300); return record(verdict); }
    const t = spawnSync('sh', ['-c', test], { cwd: tmp, encoding: 'utf8', timeout: timeoutMs,
      env: { ...process.env, TORNADO_STATE_DIR: path.join(tmp, '.tornado') } });
    if (t.status !== 0) { verdict.reason = `tests failed (exit ${t.status}): ` + String(t.stdout + t.stderr).trim().split('\n').slice(-5).join(' | ').slice(0, 400); return record(verdict); }
    verdict.accepted = true; verdict.reason = 'applies cleanly and tests pass';
    return record(verdict);
  } catch (e) {
    verdict.reason = e.message;
    return record(verdict);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function record(v) {
  fs.appendFileSync(stateFile('improvements.jsonl'), JSON.stringify(v) + '\n');
  return v;
}

module.exports = { logFailure, proposals, gate, signature, RULES };

if (require.main === module) {
  const [cmd, ...a] = process.argv.slice(2);
  if (cmd === 'log') console.log(JSON.stringify(logFailure({ module: a[0], hand: a[1], message: a.slice(2).join(' ') })));
  else if (cmd === 'propose') console.log(JSON.stringify(proposals(), null, 2));
  else if (cmd === 'gate') {
    const ti = a.indexOf('--test');
    const v = gate(a[0], ti >= 0 ? { test: a[ti + 1] } : {});
    console.log(JSON.stringify(v)); process.exitCode = v.accepted ? 0 : 1;
  } else { console.error('usage: improve.js log|propose|gate'); process.exitCode = 2; }
}
