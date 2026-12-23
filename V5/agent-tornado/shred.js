/* shred.js -- V4.3: walk a frozen tree, one leaf at a time, and keep the record.
 *
 * runTree(tree, limits, context) -> { record, meta }
 *
 * The tree comes from planner.js and is frozen here the moment the run starts: a
 * leaf can never add children mid-run, and planning happens once, up front.
 *
 * The walk is depth-first and strictly sequential. A laptop runs one local model,
 * so parallel leaves would only queue up; the run also proves it never had two
 * leaves in flight at once.
 *
 * After a parent's children finish, the parent gets one model call to write a
 * short summary of them. A parent with any failed child is marked `partial`, and
 * the run keeps going.
 *
 * Global tethers, enforced here and tested:
 *   - total subagents per run <= 16 (leaves plus retries)
 *   - total model calls per run <= 120
 *   - wall clock per run <= 45 minutes
 *   - one Stop that aborts the current model call and every leaf not yet run
 *     (the caller's AbortSignal; loop.js's own abort is reused, not reinvented)
 *
 * The record reuses plan.js's run file: kind 'agent-tornado-run', with the tree
 * and every leaf's status, check result, turns and summary. Nothing a leaf wrote
 * is copied anywhere outside work/ -- the record holds words, never file bodies.
 *
 * No web search, no outside-work/ side effects, no self-modification.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else root.Shred = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_RUN_LIMITS = {
    maxSubagents: 16,
    maxModelCalls: 120,
    maxMs: 45 * 60 * 1000,
    maxTurnsPerLeaf: 14,
    maxWritesPerLeaf: 4,
    retries: 1
  };

  const RUN_KIND = 'agent-tornado-run';
  const SIBLING_LIMIT = 1500;
  const DEFAULT_WORK_ROOT = '$HOME/Documents/agent-tornado/work';

  /* The bridge answers where `$HOME/...` landed in the call's own plan; guessing
     home here would put the copy somewhere the hands are not rooted. */
  function landedAt(record, fallback) {
    const plan = record && record.result && record.result.plan;
    const argv = plan && Array.isArray(plan.argv) ? plan.argv : null;
    if (argv && argv.length) {
      for (let i = argv.length - 1; i >= 0; i--) {
        const value = String(argv[i]);
        if (value.charAt(0) === '/') return value.replace(/\/+$/, '');
      }
    }
    return fallback;
  }

  function getSubagent(deps) {
    if (deps && deps.Subagent && typeof deps.Subagent.runLeaf === 'function') return deps.Subagent;
    try {
      if (typeof Subagent !== 'undefined' && Subagent && typeof Subagent.runLeaf === 'function') return Subagent;
    } catch (e) { /* fall through */ }
    if (typeof require === 'function') return require('./subagent.js');
    throw new Error('shred needs subagent.js');
  }

  function normaliseLimits(limits) {
    const base = Object.assign({}, DEFAULT_RUN_LIMITS, limits || {});
    const num = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.floor(Number(value)) : fallback);
    return {
      maxSubagents: num(base.maxSubagents, 16),
      maxModelCalls: num(base.maxModelCalls, 120),
      maxMs: num(base.maxMs, 45 * 60 * 1000),
      maxTurnsPerLeaf: num(base.maxTurnsPerLeaf, 8),
      maxWritesPerLeaf: num(base.maxWritesPerLeaf, 4),
      retries: Number.isFinite(Number(base.retries)) && Number(base.retries) >= 0 ? Math.floor(Number(base.retries)) : 1
    };
  }

  /* The tree is copied and deep-frozen, so nothing downstream can edit it -- not a
     leaf, not a stray reference, not the caller. The run works on this copy and
     the record describes it. */
  function freezeTree(tree) {
    const copy = JSON.parse(JSON.stringify(Array.isArray(tree) ? tree : []));
    const walk = (nodes) => {
      for (const node of nodes) {
        node.children = Array.isArray(node.children) ? node.children : [];
        node.hands = Array.isArray(node.hands) ? node.hands : [];
        walk(node.children);
        Object.freeze(node.children);
        Object.freeze(node.hands);
        Object.freeze(node);
      }
      return nodes;
    };
    walk(copy);
    return Object.freeze(copy);
  }

  function countLeaves(nodes) {
    let total = 0;
    for (const node of nodes) total += node.children && node.children.length ? countLeaves(node.children) : 1;
    return total;
  }

  function makeBudget(limits, now) {
    const startedAt = now();
    return {
      subagents: 0,
      modelCalls: 0,
      maxSubagents: limits.maxSubagents,
      maxModelCalls: limits.maxModelCalls,
      startedAt,
      maxMs: limits.maxMs,
      exhausted: '',
      elapsed() { return now() - startedAt; },
      /* Wall clock is checked before anything new starts, so a run that is out of
         time stops between leaves instead of mid-write. */
      clockOut() {
        if (this.exhausted) return true;
        if (now() - startedAt >= this.maxMs) { this.exhausted = 'wall clock'; return true; }
        return false;
      },
      takeSubagent() {
        if (this.clockOut()) return false;
        if (this.subagents >= this.maxSubagents) { this.exhausted = 'subagent'; return false; }
        this.subagents += 1;
        return true;
      },
      /* Throws so the loop turns it into a failed turn, and sets `exhausted` so
         the walk stops instead of starting the next leaf. */
      takeModelCall() {
        if (this.clockOut()) {
          this.exhausted = this.exhausted || 'wall clock';
          throw new Error('wall clock cap reached');
        }
        if (this.modelCalls >= this.maxModelCalls) {
          this.exhausted = 'model calls';
          throw new Error('model call cap reached');
        }
        this.modelCalls += 1;
        return true;
      },
      leafEvent(leaf, kind, payload) {
        if (typeof this.onEvent === 'function') this.onEvent(kind, { leaf: leaf.id, clause: leaf.clause }, payload);
      }
    };
  }

  /* --- snapshots: isolation inside the shared tree -------------------------
     The run's tree gets its own git repo (inside work/ only). A passing leaf
     commits; a failed leaf (after its retry) is rolled back to the last passing
     commit, so siblings start from known-good ground. A runner may be injected
     (opts.gitRunner) for tests; the default shells out to git and degrades to
     "unavailable" when the tree is not a real local folder (e.g. stub bridges). */
  function defaultGitRunner(dir, args) {
    const { execFileSync } = require('node:child_process');
    const { existsSync } = require('node:fs');
    if (!existsSync(dir)) return null;
    try {
      return String(execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).trim();
    } catch (error) {
      return null;
    }
  }

  function makeSnapshotter(dir, runner) {
    const run = typeof runner === 'function' ? runner : defaultGitRunner;
    const snap = {
      dir: String(dir || ''), available: false, baselineSha: null, lastGoodSha: null,
      leaves: []
    };
    snap.init = async () => {
      if (!snap.dir) return null;
      run(snap.dir, ['init', '-q']);
      run(snap.dir, ['add', '-A']);
      run(snap.dir, ['-c', 'user.name=agent-tornado', '-c', 'user.email=agent-tornado@local', 'commit', '-q', '--allow-empty', '-m', 'baseline']);
      const sha = run(snap.dir, ['rev-parse', 'HEAD']);
      if (sha) { snap.available = true; snap.baselineSha = sha; snap.lastGoodSha = sha; }
      return sha;
    };
    snap.commit = async (leafId) => {
      if (!snap.available) return null;
      run(snap.dir, ['add', '-A']);
      run(snap.dir, ['-c', 'user.name=agent-tornado', '-c', 'user.email=agent-tornado@local', 'commit', '-q', '--allow-empty', '-m', 'leaf ' + leafId + ': pass']);
      const sha = run(snap.dir, ['rev-parse', 'HEAD']);
      if (sha) { snap.lastGoodSha = sha; snap.leaves.push({ id: leafId, sha, status: 'committed' }); }
      return sha;
    };
    snap.reset = async () => {
      if (!snap.available || !snap.lastGoodSha) return null;
      run(snap.dir, ['reset', '--hard', '-q', snap.lastGoodSha]);
      run(snap.dir, ['clean', '-fdq']);
      return snap.lastGoodSha;
    };
    snap.diff = async () => {
      if (!snap.available || !snap.baselineSha) return '';
      return run(snap.dir, ['diff', snap.baselineSha, snap.lastGoodSha || snap.baselineSha]) || '';
    };
    return snap;
  }

  /* A gate leaf ("run/verify the suite", no code-change clause) whose suite is
     already green needs no subagent at all. */
  const GATE_WORD = /^\s*(run|rerun|re-run|verify|confirm|ensure|check|test|validate)\b/i;
  const CHANGE_WORD = /fix|edit|change|modify|patch|update|repair|correct|implement|refactor|replace|write/i;
  function isGateLeaf(node) {
    /* only a clause that is *itself* a re-test ("run/verify the suite again")
       is a gate: a suite-checked fix leaf must always run its subagent */
    return !!(node && node.check && node.check.type === 'suite'
      && GATE_WORD.test(String(node.clause || '')) && !CHANGE_WORD.test(String(node.clause || '')));
  }

  function siblingText(records) {
    const lines = [];
    for (const record of records) {
      if (!record) continue;
      lines.push('· ' + record.clause + ' — ' + record.status + (record.summary ? ': ' + record.summary : ''));
    }
    const text = lines.join('\n');
    return text.length > SIBLING_LIMIT ? text.slice(0, SIBLING_LIMIT) + '…' : text;
  }

  function fallbackSummary(children) {
    if (!children.length) return 'No children ran.';
    const passed = children.filter(child => child.status === 'pass').length;
    const failed = children.filter(child => child.status === 'fail' || child.status === 'partial').length;
    const stopped = children.filter(child => child.status === 'stopped').length;
    const parts = [passed + ' of ' + children.length + ' steps passed.'];
    if (failed) parts.push(failed + ' did not.');
    if (stopped) parts.push(stopped + ' were stopped before they ran.');
    parts.push(children.map(child => child.clause + ': ' + child.status).join('; ') + '.');
    return parts.join(' ');
  }

  /**
   * runTree(tree, limits, context) -> { record, meta }
   *
   * context: {
   *   task, model, runId, repo, workRoot, callModel, callTool,
   *   judge?, checkFile?, summarise?, signal?, now?, onEvent?, saveRecord?,
   *   consent?, Subagent?
   * }
   *
   * `callModel` is the leaf's chat-with-tools client; every call made here --
   * leaves, judge, parent summaries -- counts against the run's model-call cap.
   */
  async function runTree(tree, limits, context) {
    const opts = context || {};
    const lim = normaliseLimits(limits);
    const Subagent = getSubagent(opts);
    if (typeof opts.callModel !== 'function' || typeof opts.callTool !== 'function') {
      throw new Error('runTree needs callModel and callTool');
    }
    const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    const timing = { prepareMs: 0, planMs: Number(opts.planMs) || 0, leaves: [], summaryMs: 0 };
    const prepareStart = now();
    const budget = makeBudget(lim, now);
    budget.onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null;
    const signal = opts.signal || null;
    const frozen = freezeTree(tree);
    const startedAt = new Date(now()).toISOString();
    const runId = String(opts.runId || ('shred-' + now()));

    /* One copy for the whole plan, not one per leaf. The leaves of a plan are
       steps of one job: the fix one writes has to be the fix the sibling whose
       check gates the suite sees. The walk is sequential, so the shared tree is
       never concurrent; each leaf still has its own transcript and turn caps. */
    const wantedTree = String(opts.workRoot || DEFAULT_WORK_ROOT).replace(/\/+$/, '') + '/' + runId + '/tree';
    let sharedError = '';
    let treeDir = opts.workDir ? String(opts.workDir) : '';
    if (!treeDir) {
      try {
        const made = await opts.callTool('make-work-dir', { path: wantedTree }, {});
        if (!made || !made.ok) {
          sharedError = 'could not create the run work tree: ' + ((made && made.error) || 'no answer');
        } else {
          treeDir = landedAt(made, '');
          if (!treeDir) sharedError = 'the bridge did not say where the run work tree landed';
        }
        if (!sharedError) {
          const copied = await opts.callTool('copy-repo', { src: opts.repo, dst: treeDir }, {});
          if (!copied || !copied.ok || (copied.result && copied.result.exit)) {
            const detail = copied && copied.result && copied.result.output ? copied.result.output : (copied && copied.error) || 'no answer';
            sharedError = 'could not copy the repo into the run work tree: ' + String(detail).trim().slice(0, 400);
          }
        }
      } catch (error) {
        sharedError = 'the bridge could not be asked: ' + ((error && error.message) || error);
      }
    }

    /* Every model call made anywhere in this run goes through here, so the cap is
       counted once. HTTP retries (429/5xx, at most two) happen inside model.js
       and are counted there through this hook -- a retry costs cap like any
       other attempt. A 401 (no model key) and other HTTP failures are never
       retried here. `budgeted` tells the subagent not to charge it twice. */
    if (typeof opts.setAttemptHook === 'function') {
      opts.setAttemptHook(() => budget.takeModelCall());
    }
    const callModel = async (request) => {
      budget.takeModelCall();
      try {
        return await opts.callModel(request);
      } catch (error) {
        if (error && typeof error.status === 'number' && error.status >= 400) throw error;
        if (budget.exhausted || (signal && signal.aborted)) throw error;
        budget.takeModelCall();
        return await opts.callModel(request);
      }
    };
    timing.prepareMs = now() - prepareStart;

    /* Snapshot the shared tree (git inside work/ only). When the tree is a real
       local folder this is a real repo; with a stub bridge it reports
       unavailable and the walk behaves exactly as before. */
    const snapshotter = opts.snapshotter || (treeDir ? makeSnapshotter(treeDir, opts.gitRunner) : null);
    if (snapshotter && typeof snapshotter.init === 'function') await snapshotter.init();

    callModel.budgeted = true;

    const emit = (kind, payload) => {
      if (typeof opts.onEvent === 'function') opts.onEvent(kind, payload);
    };

    const stopped = () => !!(budget.exhausted || (signal && signal.aborted));

    async function summariseNode(node, children) {
      const sumStart = now();
      try {
        return await summariseNodeInner(node, children);
      } finally {
        timing.summaryMs += now() - sumStart;
      }
    }

    async function summariseNodeInner(node, children) {
      if (typeof opts.summarise === 'function') {
        const text = await opts.summarise({ clause: node.clause, children });
        return String(text == null ? fallbackSummary(children) : text).slice(0, 1200);
      }
      const lines = children.map(child => '- ' + child.clause + ': ' + child.status + (child.summary ? ' — ' + child.summary : '')).join('\n');
      try {
        const reply = await callModel({
          messages: [
            { role: 'system', content: 'You summarise finished work in three sentences. No preamble, no lists.' },
            { role: 'user', content: 'The steps under "' + node.clause + '":\n' + lines }
          ],
          tools: []
        });
        const text = String((reply && reply.content) || '').trim();
        return (text || fallbackSummary(children)).slice(0, 1200);
      } catch (error) {
        if (budget.exhausted) throw error;
        return fallbackSummary(children);
      }
    }

    async function walk(node, siblings) {
      const record = {
        id: node.id, clause: node.clause, hands: (node.hands || []).slice(),
        check: node.check ? JSON.parse(JSON.stringify(node.check)) : null,
        children: [], status: 'idle', summary: '', checkResult: null, turns: 0, attempts: 0
      };

      if (stopped()) {
        record.status = 'stopped';
        record.summary = 'not run: ' + (budget.exhausted || 'stopped');
        return record;
      }

      if (node.children && node.children.length) {
        emit('leaf-start', { id: node.id, clause: node.clause, parent: true });
        for (const child of node.children) {
          record.children.push(await walk(child, record.children));
        }
        const failed = record.children.some(child => child.status === 'fail' || child.status === 'partial');
        const anyStopped = record.children.some(child => child.status === 'stopped');
        record.status = anyStopped ? 'stopped' : (failed ? 'partial' : 'pass');
        if (!stopped()) {
          try {
            record.summary = await summariseNode(node, record.children);
            emit('parent-summary', { id: node.id, clause: node.clause, status: record.status, summary: record.summary });
          } catch (error) {
            record.summary = fallbackSummary(record.children);
            if (budget.exhausted) record.status = 'stopped';
          }
        } else {
          record.summary = 'children: ' + record.children.map(child => child.clause + ' ' + child.status).join(', ');
        }
        return record;
      }

      if (sharedError) {
        record.status = 'fail';
        record.summary = 'not run: ' + sharedError;
        record.checkResult = { ok: false, type: 'none', reason: sharedError };
        return record;
      }

      emit('leaf-start', { id: node.id, clause: node.clause, parent: false });
      const leafStart = now();

      /* Pre-check: a gate leaf whose suite is already green is marked pass with
         zero turns and zero model calls. File checks are deliberately not
         pre-passed: a pre-existing file is not this leaf's result (V4.3 rule). */
      if (isGateLeaf(node) && treeDir && !sharedError) {
        try {
          const checkRec = await opts.callTool(node.check.hand || 'run-suite', { repo: treeDir }, {});
          const body = (checkRec && checkRec.result) || {};
          const exit = typeof body.exit === 'number' ? body.exit : (checkRec && checkRec.ok ? 0 : 1);
          if (checkRec && checkRec.ok && exit === 0) {
            const ms = now() - leafStart;
            timing.leaves.push({ id: node.id, ms, checkMs: ms });
            record.status = 'pass';
            record.skipped = 'already satisfied';
            record.summary = 'already satisfied: suite exit 0 in ' + ms + 'ms · 0 turns · 0 model calls';
            record.checkResult = { ok: true, type: 'suite', hand: node.check.hand || 'run-suite', exit: 0, output: String(body.output || '').slice(-2000), prechecked: true };
            record.turns = 0;
            record.attempts = 0;
            emit('leaf-pass', { id: node.id, clause: node.clause, status: 'pass', summary: record.summary });
            return record;
          }
        } catch (error) { /* a failed pre-check just means the leaf runs */ }
      }

      const result = await Subagent.runLeaf(node, {
        runId, repo: opts.repo, workRoot: opts.workRoot, workDir: treeDir,
        callModel, callTool: opts.callTool,
        judge: opts.judge, checkFile: opts.checkFile,
        siblingSummary: siblingText(siblings),
        budget, consent: opts.consent, onEvent: emit,
        resetTree: snapshotter && typeof snapshotter.reset === 'function'
          ? () => snapshotter.reset() : null
      }, { maxTurns: lim.maxTurnsPerLeaf, maxWrites: lim.maxWritesPerLeaf, retries: lim.retries }, signal);

      record.status = result.status;
      record.summary = result.summary;
      record.checkResult = result.checkResult || null;
      record.turns = result.turns || 0;
      record.attempts = result.attempts || 0;
      if (result.diff) record.diff = result.diff;
      timing.leaves.push({ id: node.id, ms: now() - leafStart });
      /* Snapshot-as-plot-twist: pass commits, fail rolls back to last good. */
      if (snapshotter && typeof snapshotter.commit === 'function') {
        if (result.status === 'pass') {
          record.commitSha = await snapshotter.commit(node.id);
        } else if (result.status === 'fail') {
          record.rolledBackTo = await snapshotter.reset();
        }
      }
      emit(result.status === 'pass' ? 'leaf-pass' : result.status === 'stopped' ? 'run-stop' : 'leaf-fail', {
        id: node.id, clause: node.clause, status: result.status, summary: result.summary
      });
      return record;
    }

    const roots = [];
    for (const root of frozen) roots.push(await walk(root, []));

    const flat = [];
    const collect = (records) => {
      for (const record of records) {
        if (!record.children.length) flat.push(record);
        else collect(record.children);
      }
    };
    collect(roots);

    const done = !budget.exhausted && !(signal && signal.aborted) && flat.every(leaf => leaf.status === 'pass');
    const elapsedMs = budget.elapsed();
    const record = {
      kind: RUN_KIND,
      version: 2,
      mode: 'shred',
      id: runId,
      at: startedAt,
      task: String(opts.task || ''),
      model: String(opts.model || ''),
      done,
      stopped: stopped(),
      stopReason: budget.exhausted || (signal && signal.aborted ? 'stopped' : ''),
      elapsedMs,
      caps: {
        subagents: budget.subagents, modelCalls: budget.modelCalls,
        maxSubagents: lim.maxSubagents, maxModelCalls: lim.maxModelCalls, maxMs: lim.maxMs
      },
      tree: roots,
      workDir: treeDir,
      timing,
      snapshot: snapshotter ? {
        available: !!snapshotter.available, baselineSha: snapshotter.baselineSha || null,
        lastGoodSha: snapshotter.lastGoodSha || null,
        leaves: Array.isArray(snapshotter.leaves) ? snapshotter.leaves : [],
        finalDiff: snapshotter && typeof snapshotter.diff === 'function' ? String(await snapshotter.diff() || '').slice(0, 4000) : ''
      } : { available: false },
      planMeta: opts.planMeta || null,
      rawPlan: opts.planMeta && opts.planMeta.rawPlan ? opts.planMeta.rawPlan : null,
      repairedPlan: opts.planMeta && opts.planMeta.repairedPlan ? opts.planMeta.repairedPlan : null,
      repairs: opts.planMeta && Array.isArray(opts.planMeta.repairs) ? opts.planMeta.repairs : [],
      leaves: flat.map(leaf => ({
        id: leaf.id, clause: leaf.clause, status: leaf.status, summary: leaf.summary,
        checkResult: leaf.checkResult, turns: leaf.turns, attempts: leaf.attempts,
        skipped: leaf.skipped || null, commitSha: leaf.commitSha || null,
        rolledBackTo: leaf.rolledBackTo || null
      })),
      /* The saved-run list in the app reads `plan`, so the leaves are also written
         in that shape: one step per leaf, settled when it passed. */
      plan: flat.map(leaf => ({
        clause: leaf.clause,
        tool: (leaf.hands || [])[0] || null,
        args: {},
        proposed: [],
        state: leaf.status === 'pass' ? 'ok' : leaf.status === 'stopped' ? 'skipped' : 'error',
        attempts: leaf.attempts,
        output: String(leaf.summary || '').slice(0, 2000)
      }))
    };

    if (typeof opts.saveRecord === 'function') {
      try { await opts.saveRecord(record); } catch (error) { /* a failed save is not a failed run */ }
    }

    emit('run-stop', { done, stopped: record.stopped, reason: record.stopReason, leaves: flat.length });
    return {
      record,
      meta: {
        runId, leaves: countLeaves(roots), done,
        stopped: record.stopped, stopReason: record.stopReason,
        caps: record.caps, elapsedMs,
        treeFrozen: Object.isFrozen(frozen) && frozen.every(node => Object.isFrozen(node))
      }
    };
  }

  /* --- the terminal entry ---------------------------------------------------
     `node shred.js --task "..." [--yes] [--model <name>]` works with no window
     open, the same way fix.js does. The adapters (the bridge, the planner)
     live below; the walk owns every decision. parseCli and main are exported so the
     suite can test the flags without running anything. */

  const USAGE = `shred.js — shred a task into leaves and run one subagent per leaf

  node shred.js --task <text> [options]

  --task <text>        the job to shred                                  (required)
  --model <name>       the model name                       (default: from model.config.json)
  --model-url <url>    a completion endpoint, tests only -- a stub (default: the bridge)
  --repo <path>        the repo each leaf works on a copy of  (default fixtures/broken)
  --bridge <url>       the bridge that holds the hands      (default http://127.0.0.1:8800)
  --work <path>        the scratch root                   (default $HOME/Documents/agent-tornado/work)
  --turns <n>          model calls per leaf attempt                  (default 14)
  --writes <n>         files a leaf may write                          (default 4)
  --max-subagents <n>  leaves plus retries in one run                (default 16)
  --max-calls <n>      model calls in one run                       (default 120)
  --minutes <n>        wall clock for one run                        (default 45)
  --yes                let leaves write and run what they wrote, without asking
  --json               print the run record and nothing else
  --token <token>      the bridge's token (default: read from .run/, or $TORNADO_TOKEN)
`;

  const JUDGE_SCHEMA = {
    type: 'object',
    properties: { pass: { type: 'boolean' }, reason: { type: 'string' } },
    required: ['pass', 'reason']
  };

  function parseCli(argv) {
    const flags = {
      model: '', bridge: 'http://127.0.0.1:8800', modelUrl: '',
      turns: 14, writes: 4, maxSubagents: 16, maxCalls: 120, minutes: 45
    };
    for (let i = 0; i < argv.length; i++) {
      const key = argv[i];
      const value = () => argv[++i];
      if (key === '--help' || key === '-h') flags.help = true;
      else if (key === '--yes' || key === '-y') flags.yes = true;
      else if (key === '--json') flags.json = true;
      else if (key === '--task') flags.task = value();
      else if (key === '--model') flags.model = value();
      else if (key === '--model-url') flags.modelUrl = value();
      else if (key === '--repo') flags.repo = value();
      else if (key === '--bridge') flags.bridge = value();
      else if (key === '--work') flags.work = value();
      else if (key === '--token') flags.token = value();
      else if (key === '--turns') flags.turns = Number(value());
      else if (key === '--writes') flags.writes = Number(value());
      else if (key === '--max-subagents') flags.maxSubagents = Number(value());
      else if (key === '--max-calls') flags.maxCalls = Number(value());
      else if (key === '--minutes') flags.minutes = Number(value());
      else throw new Error('unknown option: ' + key);
    }
    return flags;
  }

  /* model.js run in a bare context: the same client the page uses. With a
     --model-url (tests only) it fetches that stub directly; otherwise it goes
     through the bridge, which holds the API key, with the same token as the
     hands -- the route the page and fix.js use. */
  function loadModelClient(app, modelUrl, base, token) {
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');
    const code = fs.readFileSync(path.join(app, 'model.js'), 'utf8');
    const bridgeFetch = async (route, init = {}) => {
      const { timeout = 180000, signal, ...rest } = init;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      const forward = () => controller.abort();
      if (signal) signal.aborted ? controller.abort() : signal.addEventListener('abort', forward, { once: true });
      try {
        return await fetch(String(base).replace(/\/+$/, '') + route, Object.assign({}, rest, {
          headers: Object.assign({}, rest.headers, { 'X-Tornado-Token': String(token || '') }),
          signal: controller.signal }));
      } catch (error) {
        if (error && error.name === 'AbortError') {
          throw new Error(signal && signal.aborted ? 'stopped' : `the bridge did not answer within ${Math.round(timeout / 1000)}s`);
        }
        throw error;
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', forward);
      }
    };
    const context = vm.createContext({
      fetch, AbortController, setTimeout, clearTimeout,
      console, JSON, Date, Promise, Math, Object, Array, String, Number, Error,
      ...(modelUrl ? { TORNADO_MODEL_URL: modelUrl } : { bridgeFetch })
    });
    vm.runInContext(code, context, { filename: 'agent-tornado/model.js' });
    return {
      chatWithTools: (model, messages, tools, timeoutMs, signal) => context.chatWithTools(model, messages, tools, timeoutMs, signal),
      askModel: (model, system, user, schema) => context.askModel(model, system, user, schema),
      setAttemptHook: (fn) => context.__setModelAttemptHook(fn)
    };
  }

  /* The model named in model.config.json: the CLI's default when --model is
     absent. '' means the bridge fills in whatever the file names. */
  function configModel(app) {
    try {
      const fs = require('node:fs');
      const path = require('node:path');
      const config = JSON.parse(fs.readFileSync(path.join(app, 'model.config.json'), 'utf8'));
      return String(config && config.model || '');
    } catch (error) {
      return '';
    }
  }

  /* The CLI's one write to the bridge: the run record. Exported so a scripted test
     can point it at an in-process server and see exactly what would be sent -- no
     live bridge and no model. A failed save is reported, never thrown:
     the run itself already happened. */
  async function saveRecordToBridge(base, token, record) {
    try {
      const response = await fetch(String(base).replace(/\/+$/, '') + '/api/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Tornado-Token': String(token || '') },
        body: JSON.stringify({ record })
      });
      return { ok: !!(response && response.ok), status: response ? response.status : 0 };
    } catch (error) {
      return { ok: false, status: 0, error: error && error.message ? error.message : String(error) };
    }
  }

  async function askLeave(flags) {
    if (flags.yes) return true;
    if (!process.stdin.isTTY) return false;
    const readline = require('node:readline');
    const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise(resolve => prompt.question(
      'Let every leaf rewrite files in its own work copy and run the suite on what it wrote?\n'
      + 'That runs code the model wrote, as you. Your repo is never written. [y/N] ', resolve));
    prompt.close();
    return /^y(es)?$/i.test(String(answer).trim());
  }

  function checkLabel(check) {
    if (!check) return '—';
    if (check.type === 'suite') return 'suite:' + (check.hand || 'run-suite');
    if (check.type === 'file') return 'file:' + check.path;
    return 'judge';
  }

  function printTree(nodes, depth, say) {
    for (const node of nodes) {
      say('  '.repeat(depth) + '· ' + node.clause + '  [' + checkLabel(node.check) + ']'
        + (node.hands && node.hands.length ? '  hands: ' + node.hands.join(', ') : ''));
      if (node.children && node.children.length) printTree(node.children, depth + 1, say);
    }
  }

  /* Ask a stub endpoint which models exist. Returns true/false, or null when
     the stub cannot be asked at all (caller decides). Tests only: live runs
     ask the bridge's /api/model instead. */
  async function checkModelInstalled(modelUrl, modelName) {
    if (!modelUrl) return null;
    const base = String(modelUrl).replace(/\/api\/chat$/, '').replace(/\/+$/, '');
    try {
      const response = await fetch(base + '/api/tags', { cache: 'no-store' });
      if (!response.ok) return null;
      const payload = await response.json();
      const names = (payload.models || []).map(entry => entry.name || entry.model).filter(Boolean);
      return names.indexOf(String(modelName)) >= 0;
    } catch (error) {
      return null;
    }
  }

  function printTimingTable(timing, say) {
    if (!timing) return;
    say('timing');
    say('  prepare   ' + timing.prepareMs + 'ms');
    say('  plan      ' + (timing.planMs || 0) + 'ms');
    for (const leaf of timing.leaves || []) {
      say('  leaf ' + leaf.id + '  ' + leaf.ms + 'ms' + (leaf.checkMs ? ' (check ' + leaf.checkMs + 'ms)' : ''));
    }
    say('  summaries ' + (timing.summaryMs || 0) + 'ms');
  }

  async function main(argv, app) {
    const path = require('node:path');
    const Loop = require('./loop.js');
    const Planner = require('./planner.js');
    const fix = require('./fix.js');
    const APP = app || __dirname;

    let flags;
    try {
      flags = parseCli(argv);
    } catch (error) {
      process.stderr.write(error.message + '\n\n' + USAGE);
      return 2;
    }
    if (flags.help || !flags.task) {
      process.stdout.write(USAGE);
      return flags.help ? 0 : 2;
    }

    const say = text => { if (!flags.json) process.stdout.write(text + '\n'); };
    const base = flags.bridge.replace(/\/+$/, '');
    const token = fix.bridgeToken(base, flags.token);
    const callTool = fix.bridgeTool(base, token);

    /* Fail before the plan, not after it: a missing bridge would otherwise read as
       "every leaf failed", which is the wrong story. */
    let available = [];
    try {
      const response = await fetch(base + '/api/tools', { cache: 'no-store', headers: { 'X-Tornado-Token': token } });
      if (response.status === 401) {
        process.stderr.write('the bridge at ' + base + ' refused this token — pass --token, or set TORNADO_TOKEN\n');
        return 2;
      }
      if (!response.ok) throw new Error('HTTP ' + response.status);
      available = (await response.json()).tools || [];
    } catch (error) {
      process.stderr.write('the bridge is not answering at ' + base + ' (' + error.message + ')\n');
      process.stderr.write('start it with ./launch.command, or python3 hands.py --start --port 8800\n');
      return 2;
    }
    if (!available.some(tool => tool.id === 'run-suite')) {
      process.stderr.write('no run-suite hand — installed: ' + available.map(tool => tool.id).sort().join(', ') + '\n');
      return 2;
    }

    const modelUrl = flags.modelUrl
      || (typeof process !== 'undefined' && process.env ? process.env.TORNADO_MODEL_URL : '');
    const client = loadModelClient(APP, modelUrl, base, token);
    const modelName = flags.model || configModel(APP);

    /* Model check through the bridge: without a key the run stops here, naming
       the variable to set -- never a silent fallback to another model. A
       --model-url stub skips the check, as does TORNADO_SKIP_MODEL_CHECK. */
    const skipModelCheck = !!modelUrl
      || (typeof process !== 'undefined' && process.env && process.env.TORNADO_SKIP_MODEL_CHECK);
    if (!skipModelCheck) {
      try {
        const infoResponse = await fetch(base + '/api/model', { cache: 'no-store', headers: { 'X-Tornado-Token': token } });
        const info = infoResponse.ok ? await infoResponse.json() : null;
        if (info && info.ok && !info.keySet) {
          /* Don't just die: say once how to set the key, then do the part that
             needs no model -- run the suite on the repo and report it. */
          process.stderr.write(keyHelp(info.apiKeyEnv) + '\n');
          return await scriptedFallback({ flags, base, token, callTool, say, available });
        }
      } catch (error) { /* the bridge check above already passed; a missing /api/model is not fatal */ }
    }

    /* Warm-up: keep the model loaded while planning/copying happens, so the
       first leaf never pays to load it twice. Fired, not awaited here. */
    const warmup = client.chatWithTools(modelName,
      [{ role: 'user', content: 'ping' }], [], 60000).catch(() => null);
    const repo = flags.repo ? path.resolve(flags.repo) : path.resolve(APP, '..', 'fixtures', 'broken');
    const workRoot = flags.work || Loop.WORK_ROOT;
    const consent = await askLeave(flags);
    const runId = new Date().toISOString().replace(/[:.]/g, '-');

    say('task   ' + flags.task);
    say('repo   ' + repo);
    say('model  ' + modelName + ' · leaves write ' + (consent ? 'with leave' : 'read and test only'));

    let plan;
    const planStart = Date.now();
    try {
      await warmup;
      plan = await Planner.planTask(modelName, flags.task, { maxDepth: 3, maxWidth: 5, maxLeaves: 12 }, {
        askModel: (model, system, user, schema) => client.askModel(model, system, user, schema),
        parseBrief: require('./tornado.js').parseBrief,
        log: line => say('plan   ' + line)
      });
    } catch (error) {
      process.stderr.write('the plan failed: ' + (error && error.message ? error.message : error) + '\n');
      return 1;
    }
    say('\nplan   ' + plan.meta.leaves + ' leaves · ' + (plan.meta.fallback ? 'fallback from parseBrief' : 'model-planned')
      + (plan.meta.droppedUnknownHands ? ' · dropped ' + plan.meta.droppedUnknownHands + ' unknown hand(s)' : '')
      + (plan.meta.droppedEmptyClauses ? ' · dropped ' + plan.meta.droppedEmptyClauses + ' empty clause(s)' : ''));
    printTree(plan.tree, 0, say);

    const judge = async ({ rubric, clause, summary }) => {
      const parsed = await client.askModel(modelName,
        'You judge one finished step. Reply with JSON only: {"pass":true|false,"reason":"one sentence"}.',
        JSON.stringify({ clause, rubric, summary: String(summary || '').slice(0, 1500) }), JUDGE_SCHEMA);
      return { pass: !!(parsed && parsed.pass), reason: String((parsed && parsed.reason) || '').slice(0, 200) };
    };

    const abort = new AbortController();
    const onInterrupt = () => { process.stderr.write('\nstopping…\n'); abort.abort(); };
    process.once('SIGINT', onInterrupt);

    say('\nrun    ' + runId);
    const started = Date.now();
    let outcome;
    // a run whose record could not be saved is reported, but it is not a success
    let recordSaved = true;
    try {
      outcome = await runTree(plan.tree, {
        maxSubagents: flags.maxSubagents, maxModelCalls: flags.maxCalls,
        maxMs: flags.minutes * 60 * 1000, maxTurnsPerLeaf: flags.turns,
        maxWritesPerLeaf: flags.writes
      }, {
        task: flags.task, model: modelName, runId, repo, workRoot, consent,
        planMs: Date.now() - planStart, planMeta: plan.meta,
        signal: abort.signal,
        callModel: ({ messages, tools }) => client.chatWithTools(modelName, messages, tools, undefined, abort.signal),
        setAttemptHook: client.setAttemptHook,
        callTool, judge,
        onEvent: (kind, payload) => {
          if (flags.json) return;
          if (kind === 'leaf-start' && !payload.parent) say('leaf   ' + payload.id + '  ' + payload.clause);
          else if (kind === 'leaf-pass') say('  pass ' + payload.id + '  ' + payload.summary);
          else if (kind === 'leaf-fail') say('  fail ' + payload.id + '  ' + payload.summary);
          else if (kind === 'parent-summary') say('  sum  ' + payload.id + '  ' + payload.status);
        },
        saveRecord: async (record) => {
          const saved = await saveRecordToBridge(base, token, record);
          recordSaved = saved.ok;
          if (saved.ok) say('record saved · ' + runId);
          else say('record not saved: ' + (saved.error || 'HTTP ' + saved.status));
        }
      });
    } finally {
      process.removeListener('SIGINT', onInterrupt);
    }

    if (flags.json) {
      process.stdout.write(JSON.stringify(outcome.record, null, 2) + '\n');
      return outcome.record.done && recordSaved ? 0 : 1;
    }

    const record = outcome.record;
    say('\nleaves');
    for (const leaf of record.leaves) {
      say('  ' + leaf.status.padEnd(8) + leaf.id + '  ' + leaf.clause + ' — ' + leaf.summary);
    }
    say('\nsummary '
      + record.leaves.filter(leaf => leaf.status === 'pass').length + ' pass · '
      + record.leaves.filter(leaf => leaf.status === 'fail').length + ' fail · '
      + record.leaves.filter(leaf => leaf.status === 'stopped').length + ' stopped');
    say('caps    ' + record.caps.subagents + '/' + record.caps.maxSubagents + ' subagents · '
      + record.caps.modelCalls + '/' + record.caps.maxModelCalls + ' model calls · '
      + Math.round((Date.now() - started) / 1000) + 's');
    printTimingTable(record.timing, say);
    if (record.snapshot) {
      say('snapshot ' + (record.snapshot.available
        ? 'baseline ' + String(record.snapshot.baselineSha || '').slice(0, 7) + ' · last good ' + String(record.snapshot.lastGoodSha || '').slice(0, 7)
        : 'unavailable (tree not a local folder)'));
    }
    say('verdict ' + (record.done ? 'all leaves passed' : 'not done' + (record.stopReason ? ' — ' + record.stopReason : '')));
    if (!recordSaved) say('the record was not saved — the run itself still stands');
    return record.done && recordSaved ? 0 : 1;
  }

  return {
    runTree, freezeTree, makeBudget, normaliseLimits, fallbackSummary, siblingText,
    makeSnapshotter, isGateLeaf,
    parseCli, main, saveRecordToBridge, checkModelInstalled, USAGE, JUDGE_SCHEMA,
    DEFAULT_RUN_LIMITS, RUN_KIND, SIBLING_LIMIT,
    keyHelp: (name) => keyHelp(name)
  };
});

// run only as a command, so the suite can require the walk and test the flags.
// The exit code is set, not forced: process.exit() would cut off a pipe's still-
// buffered usage text before the shell ever saw it.
if (typeof require === 'function' && require.main === module) {
  module.exports.main(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  }).catch(error => {
    process.stderr.write('shred.js failed: ' + (error && error.stack ? error.stack : error) + '\n');
    process.exitCode = 1;
  });
}

/* One clear message on setting the model key, used wherever it is missing. */
function keyHelp(name) {
  const v = name || 'FREELLMAPI_KEY';
  return 'no model key: ' + v + ' is not set. Set it once, then relaunch the tornado:\n'
    + '  1. echo \'export ' + v + '=<your key>\' >> ~/.zshrc   (Terminal runs)\n'
    + '  2. launchctl setenv ' + v + ' <your key>              (apps opened from Finder)\n'
    + 'Running without the model: the suite only, no edits.';
}

/* No key: plan nothing, edit nothing -- run the repo's suite once through the
   bridge and report it, so the run still tells you where things stand. */
async function scriptedFallback({ flags, callTool, say }) {
  const path = require('path'), fs = require('fs'), os = require('os');
  const repo = flags.repo ? path.resolve(flags.repo) : path.resolve(__dirname, '..', 'fixtures', 'broken');
  // the suite runs on a scratch copy, never on the repo itself
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tornado-scripted-'));
  fs.cpSync(repo, scratch, { recursive: true, filter: src => !/(^|\/)\.git(\/|$)/.test(src) });
  say('mode   scripted (no model key): run-suite on a scratch copy, no edits');
  const record = await callTool('run-suite', { repo: scratch });
  const r = record && record.result ? record.result : {};
  const out = String(r.output || r.stdout || record.error || '').trim().split('\n').slice(-15).join('\n');
  say(out);
  say('blocked: every step that needs the model waits for the key (see above)');
  if (flags.json) process.stdout.write(JSON.stringify({ ok: false, mode: 'scripted', reason: 'no model key', suite: record }) + '\n');
  return 3;
}

