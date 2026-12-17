/* subagent.js -- V4.3: one leaf, one narrow world, one check.
 *
 * runLeaf(leaf, context, limits, signal) -> LeafResult
 *
 * A leaf is a node from planner.js: { id, clause, children: [], hands: [...],
 * check: { type: 'suite' | 'file' | 'judge', ... } }.
 *
 * This file does not rewrite the repair loop. It wraps loop.js and gives it a
 * smaller world:
 *   - its own work folder: work/<run-id>/<leaf-id>/
 *   - only the hands in leaf.hands (plus the loop's plumbing and the check's
 *     suite hand), enforced at the bridge call so the model cannot reach past it
 *   - a transcript that starts with the clause, the check, and a summary of what
 *     its finished siblings produced (<= 1,500 characters). It never sees the tree.
 *   - its own turn cap (default 8) and write cap (default 4)
 *
 * LeafResult is { status: 'pass' | 'fail' | 'stopped', summary, diff?, turns,
 * checkResult, attempts }. The status comes from the check, never from the model
 * saying it finished. One retry: a failed leaf runs once more with the failure in
 * its transcript, then stays failed. No loops.
 *
 * No web search, no side effect outside work/, no self-modification: a leaf may
 * only name hands its parent gave it, and every hand is already rooted in work/.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else root.Subagent = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_LEAF_LIMITS = { maxTurns: 8, maxWrites: 4, retries: 1 };

  /* The loop's own plumbing. A leaf is not given these; they are how the copy is
     made and how its delta is read, and none of them can name anything outside
     the run's work folder. */
  const PLUMBING = ['make-work-dir', 'copy-repo', 'repo-delta', 'repo-diff'];

  const SIBLING_LIMIT = 1500;
  const FAILURE_LIMIT = 600;
  const SUMMARY_LIMIT = 600;

  function getLoop(deps) {
    if (deps && deps.Loop && typeof deps.Loop.createLoop === 'function') return deps.Loop;
    try {
      if (typeof Loop !== 'undefined' && Loop && typeof Loop.createLoop === 'function') return Loop;
    } catch (e) { /* fall through */ }
    if (typeof require === 'function') return require('./loop.js');
    throw new Error('subagent needs loop.js');
  }

  function normaliseLimits(limits, run) {
    const base = Object.assign({}, DEFAULT_LEAF_LIMITS, limits || {});
    const pick = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.floor(Number(value)) : fallback);
    const out = {
      maxTurns: pick(base.maxTurns, run ? pick(run.maxTurnsPerLeaf, 8) : 8),
      maxWrites: pick(base.maxWrites, run ? pick(run.maxWritesPerLeaf, 4) : 4),
      retries: Number.isFinite(Number(base.retries)) && Number(base.retries) >= 0 ? Math.floor(Number(base.retries)) : 1
    };
    return out;
  }

  /* Clause verbs that ask for code to be changed. A leaf posed that way with no
     hands of its own (the planner named the step but not the tools) still has to
     look at the copy and write to it, so read and write hands are its default.
     A leaf whose parent did name hands keeps exactly those: the grant stays the
     parent's decision, and `work-*`/`write-file` all resolve inside work/. */
  const CHANGE = /fix|edit|change|modify|patch|update|repair|correct|implement|refactor|replace|write/i;
  const CHANGE_HANDS = ['work-list', 'work-read', 'work-search', 'write-file'];

  function allowedHands(leaf) {
    const set = new Set(PLUMBING);
    const own = (leaf && leaf.hands) || [];
    for (const hand of own) set.add(String(hand));
    const check = leaf && leaf.check;
    if (check && check.type === 'suite') set.add(check.hand || 'run-suite');
    if (!own.length && CHANGE.test(String((leaf && leaf.clause) || ''))) {
      for (const hand of CHANGE_HANDS) set.add(hand);
    }
    return set;
  }

  function describeCheck(check) {
    if (!check) return 'no check';
    if (check.type === 'suite') return 'the test hand ' + (check.hand || 'run-suite') + ' must exit 0';
    if (check.type === 'file') return 'the file ' + check.path + ' must exist in your work folder and be non-empty'
      + (check.judgeRubric ? ', and a judge must also pass: ' + check.judgeRubric : '');
    if (check.type === 'judge') return 'a judge scores your result against: ' + check.rubric;
    return 'no check';
  }

  /* The leaf's whole view of the plan: its clause, its check, and (bounded) what
     its finished siblings produced. Never the tree. */
  function buildGoal(leaf, siblingSummary, lastFailure) {
    const parts = [String(leaf.clause || '').trim(), 'Check: ' + describeCheck(leaf.check)];
    const siblings = String(siblingSummary == null ? '' : siblingSummary).trim();
    if (siblings) parts.push('Finished siblings so far:\n' + siblings.slice(0, SIBLING_LIMIT));
    if (lastFailure) {
      parts.push('The previous attempt at this step failed: ' + String(lastFailure).slice(0, FAILURE_LIMIT)
        + '\nFix that, or take a different approach.');
    }
    return parts.join('\n\n');
  }

  async function runCheck(check, ctx) {
    const signal = ctx.signal;
    if (signal && signal.aborted) return { ok: false, type: 'stopped', reason: 'stopped' };
    if (!check) return { ok: true, type: 'none', reason: 'no check was declared' };
    const callTool = ctx.callTool;
    if (check.type === 'suite') {
      const hand = check.hand || 'run-suite';
      const record = await callTool(hand, { repo: ctx.workDir }, {});
      const body = (record && record.result) || {};
      const exit = typeof body.exit === 'number' ? body.exit : (record && record.ok ? 0 : 1);
      const output = String(body.output != null ? body.output : (record && record.error) || '');
      return {
        ok: !!(record && record.ok) && exit === 0, type: 'suite', hand, exit,
        output: output.slice(-2000)
      };
    }
    if (check.type === 'file') {
      // a file check is satisfied by a file this leaf wrote; a file that was
      // already there (or written by a sibling) is not this leaf's result
      if (!ctx.writes) {
        return { ok: false, type: 'file', path: check.path, reason: 'the leaf wrote nothing' };
      }
      let fileResult;
      if (typeof ctx.checkFile === 'function') {
        fileResult = await ctx.checkFile(ctx.workDir, check.path);
      } else {
        const target = String(ctx.workDir || '').replace(/\/+$/, '') + '/' + String(check.path || '').replace(/^\/+/, '');
        const record = await callTool('work-read', { path: target }, {});
        const body = (record && record.result) || {};
        const output = String(body.output != null ? body.output : (record && record.error) || '');
        fileResult = {
          ok: !!(record && record.ok) && output.trim().length > 0,
          type: 'file', path: check.path, bytes: output.length,
          reason: output.trim().length ? 'non-empty' : 'missing or empty'
        };
      }
      /* Judge-on-prose: a prose leaf (file check with judgeRubric) must pass
         BOTH. A judge is never the only check on a code-changing leaf. */
      if (fileResult && fileResult.ok && check.judgeRubric && typeof ctx.judge === 'function') {
        const verdict = await ctx.judge({
          rubric: String(check.judgeRubric), clause: ctx.clause, summary: ctx.summary, turns: ctx.turns
        });
        if (!(verdict && verdict.pass)) {
          return {
            ok: false, type: 'file+judge', path: check.path, rubric: String(check.judgeRubric),
            reason: 'file ok, judge failed: ' + String((verdict && verdict.reason) || '')
          };
        }
        return Object.assign({}, fileResult, { type: 'file+judge', reason: 'non-empty and judge pass' });
      }
      return fileResult;
    }
    if (check.type === 'judge') {
      if (typeof ctx.judge !== 'function') {
        return { ok: false, type: 'judge', rubric: check.rubric, reason: 'no judge was available' };
      }
      const verdict = await ctx.judge({
        rubric: check.rubric, clause: ctx.clause, summary: ctx.summary, turns: ctx.turns
      });
      return {
        ok: !!(verdict && verdict.pass), type: 'judge', rubric: check.rubric,
        reason: String((verdict && verdict.reason) || '').slice(0, 200)
      };
    }
    return { ok: false, type: String(check.type || 'unknown'), reason: 'unknown check type' };
  }

  function summariseResult(result, checkResult, attempts) {
    const reason = String((result && result.reason) || 'ran');
    const check = checkResult
      ? (checkResult.type === 'suite' ? 'suite exit ' + checkResult.exit
        : checkResult.type === 'file' ? (checkResult.ok ? 'file present' : 'file ' + (checkResult.reason || 'missing'))
          : checkResult.type === 'none' ? 'no check declared'
            : checkResult.type === 'file+judge' ? 'file+judge ' + (checkResult.ok ? 'pass' : 'fail') + (checkResult.reason ? ': ' + checkResult.reason : '')
            : checkResult.type === 'turns' ? 'out of turns'
              : 'judge ' + (checkResult.ok ? 'pass' : 'fail') + (checkResult.reason ? ': ' + checkResult.reason : ''))
      : 'no check';
    const writes = result && Array.isArray(result.writes) ? result.writes.length : 0;
    return (reason + ' · ' + check + ' · ' + writes + ' write' + (writes === 1 ? '' : 's')
      + (attempts > 1 ? ' · attempt ' + attempts : '')).slice(0, SUMMARY_LIMIT);
  }

  function leafResult(status, summary, extra) {
    return Object.assign({ status, summary: String(summary || '').slice(0, SUMMARY_LIMIT), turns: 0, attempts: 0, checkResult: null }, extra || {});
  }

  /**
   * runLeaf(leaf, context, limits, signal) -> LeafResult
   *
   * context: {
   *   runId, repo, workRoot, callModel, callTool, judge?, checkFile?,
   *   siblingSummary?, budget?, Loop?
   * }
   * budget (from shred.js) counts subagents and model calls; without one the leaf
   * is simply bounded by its own turn and write caps.
   */
  async function runLeaf(leaf, context, limits, signal) {
    const opts = context || {};
    const lim = normaliseLimits(limits, opts.runLimits);
    const sig = signal || opts.signal || null;
    const Loop = getLoop(opts);
    const budget = opts.budget || null;
    const result = leafResult('fail', 'the leaf did not run');

    if (!opts.callModel || !opts.callTool) throw new Error('runLeaf needs callModel and callTool');
    if (sig && sig.aborted) return leafResult('stopped', 'stopped before this leaf ran');

    let lastFailure = '';
    // a plan run hands every leaf the run's one work tree; a standalone leaf has
    // none and makes its own. A retry reuses whichever folder the attempt used:
    // copying into a non-empty one is refused, and a fresh copy would throw away
    // what the first attempt wrote.
    let workDir = opts.workDir ? String(opts.workDir) : '';
    // a write in any attempt counts: the file is in the folder either way
    let wroteSomething = false;
    let attempts = 0;
    for (let attempt = 0; attempt <= lim.retries; attempt++) {
      /* The retry starts from the last good snapshot, not from the first
         attempt's mess (shred.js wires this to the tree's git rollback). */
      if (attempt > 0 && typeof opts.resetTree === 'function') {
        try { await opts.resetTree(); } catch (error) { /* a failed reset does not block the retry */ }
      }
      if (sig && sig.aborted) {
        result.status = 'stopped';
        result.summary = 'stopped';
        result.attempts = attempts;
        return result;
      }
      if (budget && !budget.takeSubagent()) {
        result.status = 'fail';
        result.summary = 'not run: ' + (budget.exhausted || 'subagent cap') + ' cap reached';
        result.capped = true;
        result.attempts = attempts;
        return result;
      }
      attempts += 1;

      const allowed = allowedHands(leaf);
      let writes = 0;
      let stopped = false;

      const callModel = async (request) => {
        if (sig && sig.aborted) { stopped = true; throw new Error('stopped'); }
        let lastError;
        // one retry here, on top of the walk's own: a model that drops a
        // connection once must not read as a failed leaf
        for (let tryIndex = 0; tryIndex < 2; tryIndex++) {
          try {
            // the walk may already have wrapped this client to count against the
            // run's model-call cap; counting again here would charge twice
            if (budget && !(opts.callModel && opts.callModel.budgeted)) budget.takeModelCall();
            return await opts.callModel(request);
          } catch (error) {
            lastError = error;
            if ((sig && sig.aborted) || (budget && budget.exhausted)) throw error;
            if (typeof setTimeout === 'function') await new Promise(resolve => setTimeout(resolve, 200));
          }
        }
        throw lastError;
      };
      const callTool = async (id, args, options) => {
        if (sig && sig.aborted) { stopped = true; return { ok: false, error: 'stopped' }; }
        if (!allowed.has(String(id))) {
          return { ok: false, error: 'refused: ' + id + ' is not one of this leaf\'s hands' };
        }
        if (id === 'write-file') {
          if (writes >= lim.maxWrites) {
            return { ok: false, error: 'refused: this leaf has already written ' + lim.maxWrites + ' files' };
          }
          writes += 1;
        }
        return opts.callTool(id, args, options);
      };

      const loop = Loop.createLoop({
        repo: opts.repo,
        goal: buildGoal(leaf, opts.siblingSummary, lastFailure),
        suite: leaf.check && leaf.check.type === 'suite' ? (leaf.check.hand || 'run-suite') : (opts.suiteHand || 'run-suite'),
        workRoot: opts.workRoot,
        runId: String(opts.runId || 'run') + '/' + String(leaf.id || 'leaf'),
        workDir,
        maxTurns: lim.maxTurns,
        consent: opts.consent !== false,
        callModel,
        callTool,
        onEvent: (kind, payload) => {
          if (budget) budget.leafEvent(leaf, kind, payload);
          if (typeof opts.onEvent === 'function') opts.onEvent(kind, payload, leaf);
        }
      });

      const onAbort = () => loop.stop();
      if (sig) sig.addEventListener('abort', onAbort, { once: true });
      let outcome;
      try {
        outcome = await loop.run();
      } finally {
        if (sig) sig.removeEventListener('abort', onAbort);
      }

      if (outcome && outcome.workDir) workDir = String(outcome.workDir);
      if (writes > 0) wroteSomething = true;
      const turns = Array.isArray(outcome.turns) ? outcome.turns.length : 0;
      const delta = (outcome.turns || []).filter(turn => turn.tool === 'repo_delta').pop();

      if (stopped || (sig && sig.aborted) || outcome.reason === 'stopped') {
        result.status = 'stopped';
        result.summary = 'stopped mid-leaf';
        result.turns = turns;
        result.attempts = attempts;
        return result;
      }

      if (budget && budget.exhausted) {
        result.status = 'fail';
        result.summary = 'not finished: ' + budget.exhausted + ' cap reached';
        result.turns = turns;
        result.attempts = attempts;
        result.capped = true;
        return result;
      }

      if (outcome.outcome === 'blocked' || !outcome.workDir) {
        result.status = 'fail';
        result.summary = String(outcome.reason || 'the leaf could not start').slice(0, SUMMARY_LIMIT);
        result.turns = turns;
        result.attempts = attempts;
        result.checkResult = { ok: false, type: 'none', reason: 'the leaf never got a work folder' };
        return result;
      }

      // a leaf that burned its turns never finished, so it does not pass -- not
      // even when it carries no check of its own
      const outOfTurns = /^out of turns/.test(String(outcome.reason || ''));
      const checkResult = outOfTurns
        ? { ok: false, type: 'turns', reason: 'out of turns before the leaf finished' }
        : await runCheck(leaf.check, {
          callTool: opts.callTool, workDir: outcome.workDir, judge: opts.judge,
          checkFile: opts.checkFile, clause: leaf.clause, writes: wroteSomething ? 1 : 0,
          summary: summariseResult(outcome, null, attempts), turns, signal: sig
        });

      const passed = !!(checkResult && checkResult.ok);
      const summary = summariseResult(outcome, checkResult, attempts);
      result.status = passed ? 'pass' : 'fail';
      result.summary = summary;
      result.turns = turns;
      result.attempts = attempts;
      result.checkResult = checkResult;
      if (delta && delta.output) result.diff = String(delta.output).slice(0, 2000);
      if (passed) return result;
      lastFailure = summary + (checkResult && checkResult.output ? '\n' + String(checkResult.output).slice(-800) : '');
    }
    return result;
  }

  return {
    runLeaf, runCheck, allowedHands, buildGoal, describeCheck, normaliseLimits,
    DEFAULT_LEAF_LIMITS, PLUMBING, SIBLING_LIMIT
  };
});
