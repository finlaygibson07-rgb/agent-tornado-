'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

process.env.TORNADO_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'improve-state-'));
const imp = require('./improve.js');

test('failures group by signature and known ones get a fix proposal', () => {
  imp.logFailure({ module: 'transcribe', hand: 'hand', message: 'whisper-cli timed out after 120s' });
  imp.logFailure({ module: 'transcribe', hand: 'hand', message: 'whisper-cli timed out after 248s' });
  imp.logFailure({ module: 'shorts', hand: 'cut', message: 'something odd /tmp/x.mp4' });
  const p = imp.proposals();
  assert.equal(p.length, 2);
  assert.equal(p[0].count, 2);
  assert.ok(p[0].known && /timeout/i.test(p[0].proposal));
  assert.equal(p[1].known, false);
});

function tinyRepo() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'improve-repo-'));
  fs.writeFileSync(path.join(d, 'value.txt'), 'bad\n');
  fs.writeFileSync(path.join(d, 'check.sh'), 'grep -q good value.txt\n');
  for (const c of [['init', '-q'], ['add', '.'], ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'x']]) spawnSync('git', c, { cwd: d });
  return d;
}
function patch(dir, to) {
  fs.writeFileSync(path.join(dir, 'value.txt'), to);
  const diff = spawnSync('git', ['diff'], { cwd: dir, encoding: 'utf8' }).stdout;
  spawnSync('git', ['checkout', '--', 'value.txt'], { cwd: dir });
  const f = path.join(dir, '..', path.basename(dir) + '-' + to.trim() + '.patch');
  fs.writeFileSync(f, diff); return f;
}

test('gate accepts a patch only when it applies and the tests pass, and never touches the live tree', () => {
  const repo = tinyRepo();
  const good = imp.gate(patch(repo, 'good\n'), { repo, test: 'sh check.sh' });
  assert.equal(good.accepted, true, good.reason);
  const bad = imp.gate(patch(repo, 'worse\n'), { repo, test: 'sh check.sh' });
  assert.equal(bad.accepted, false);
  assert.match(bad.reason, /tests failed/);
  assert.equal(fs.readFileSync(path.join(repo, 'value.txt'), 'utf8'), 'bad\n');
});

test('a fix accepted by the gate drops out of the proposals', () => {
  const sig = imp.proposals()[0].signature;
  const repo = tinyRepo();
  imp.gate(patch(repo, 'good\n'), { repo, test: 'sh check.sh', signature: sig });
  assert.ok(!imp.proposals().some(p => p.signature === sig));
});
