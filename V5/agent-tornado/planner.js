/* planner.js -- V4.3 the Shredder: the planner model tears a task into a tree.
 *
 * planTask(model, task, limits) -> { tree, meta }.
 *
 * A node is { id, clause, children, hands: [toolId], check: Check }.
 * A check is one of:
 *   { type: 'suite', hand: 'run-suite' | 'python-suite' }
 *   { type: 'file', path: '<relative path in the leaf work folder>' }
 *   { type: 'judge', rubric: '<one line>', }
 * suite is preferred over file, file over judge.
 *
 * Rules, in order:
 * - The default model is whatever model.config.json names: an empty model is
 *   passed through to the bridge, which fills in the config's model.
 * - A typed outline wins: if parseBrief(task) already has structure, that
 *   structure is the plan and the model may only fill in leaves (hands/checks).
 *   The planner only invents structure for a plain one-line task.
 * - Validation: unknown hands are dropped, empty clauses are dropped, depth and
 *   width are clipped to the limits. Counts are reported in meta.
 * - Fallback: if the model's answer fails validation twice, parseBrief is used
 *   and meta.fallback is true. A bad plan never crashes a run.
 * - No web search, no outside-work/ side effects, no self-modification. This
 *   file only builds a tree; it never runs it.
 *
 * model may be a name string (or '' for the config's model) with deps.askModel,
 * or a scripted
 * stand-in { ask: async (system, user, schema) -> parsed } used by the tests.
 * In the browser it uses the page's askModel; in node the caller passes one in.
 *
 * Loaded after tornado.js and model.js. UMD like loop.js/tornado.js so the
 * suite can require it with no DOM, no clock and no fetch of its own.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else root.Planner = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* The model is chosen in model.config.json, not here: '' passes through to
     the bridge, which fills in the config's model. Kept in one place so the
     export shape stays stable. */
  const DEFAULT_MODEL = '';

  /* Limits (defaults): depth <= 3, children per node <= 5, leaves <= 12. */
  const DEFAULT_LIMITS = { maxDepth: 3, maxWidth: 5, maxLeaves: 12 };

  /* Every hand the loop or the plan may name. Regenerate with:
   *   python3 hands.py --check   (lists the manifests under tools/)
   * Kept here so unknown hands from the model are dropped, never run. */
  const KNOWN_HANDS = [
    'git-status', 'run-tests',
    'list-dir', 'read-file', 'search-text',
    'write-note',
    'make-work-dir', 'copy-repo', 'write-file',
    'run-suite', 'python-suite', 'repo-delta', 'repo-diff',
    'work-list', 'work-read', 'work-search',
    'read-web'
  ];

  const SUITE_HANDS = ['run-suite', 'python-suite'];

  const PLAN_SCHEMA = {
    type: 'object',
    properties: {
      nodes: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            clause: { type: 'string' },
            children: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  clause: { type: 'string' },
                  children: { type: 'array' },
                  hands: { type: 'array', items: { type: 'string' } },
                  check: { type: 'object' }
                }
              }
            },
            hands: { type: 'array', items: { type: 'string' } },
            check: { type: 'object' }
          },
          required: ['clause']
        }
      }
    },
    required: ['nodes']
  };

  function normsLimits(limits) {
    const base = Object.assign({}, DEFAULT_LIMITS, limits || {});
    const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : d);
    return { maxDepth: num(base.maxDepth, 3), maxWidth: num(base.maxWidth, 5), maxLeaves: num(base.maxLeaves, 12) };
  }

  function getParseBrief(deps) {
    if (deps && typeof deps.parseBrief === 'function') return deps.parseBrief;
    try {
      if (typeof Tornado !== 'undefined' && Tornado && typeof Tornado.parseBrief === 'function') {
        return Tornado.parseBrief.bind(Tornado);
      }
    } catch (e) { /* fall through to require */ }
    if (typeof require === 'function') {
      try {
        const t = require('./tornado.js');
        if (t && typeof t.parseBrief === 'function') return t.parseBrief.bind(t);
      } catch (e) { /* no tornado available */ }
    }
    return null;
  }

  function asOneClause(text) {
    return String(text == null ? '' : text)
      .replace(/\s+/g, ' ')
      .replace(/:/g, ' -')
      .trim();
  }

  function normaliseCheck(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const type = String(raw.type || '').trim();
    if (type === 'suite') {
      const hand = String(raw.hand || 'run-suite').trim();
      if (SUITE_HANDS.indexOf(hand) >= 0) return { type: 'suite', hand };
      return { type: 'suite', hand: 'run-suite' };
    }
    if (type === 'file') {
      const p = String(raw.path || '').trim();
      if (!p) return null;
      if (p.charAt(0) === '/' || p.indexOf('..') >= 0) return null;
      const out = { type: 'file', path: p };
      const rubric = String(raw.judgeRubric || '').trim().slice(0, 200);
      if (rubric) out.judgeRubric = rubric;
      return out;
    }
    if (type === 'judge') {
      const rubric = String(raw.rubric || '').trim().slice(0, 200);
      if (!rubric) return null;
      return { type: 'judge', rubric };
    }
    return null;
  }

  function defaultCheckFor(clause) {
    const text = String(clause || '').toLowerCase();
    if (/test|suite|pass|green|fix/.test(text)) return { type: 'suite', hand: 'run-suite' };
    if (/note|write|file|paragraph|report|doc/.test(text)) return { type: 'file', path: 'note.md' };
    return { type: 'judge', rubric: String(clause).slice(0, 120) || 'the leaf output satisfies its clause' };
  }

  /* A clause that asks for code to change gets the hands to change it: read the
     copy, then write it. Without this a leaf like "modify sum.js" is posed with
     no hands at all and cannot do the one thing it was asked to do. */
  const CHANGE = /fix|edit|change|modify|patch|update|repair|correct|implement|refactor|replace|write/;

  /* Steps no hand can carry out. There is no commit, push or deploy hand, so a
     leaf asking for one can never earn its check; the plan drops it instead of
     stranding it. */
  const IMPOSSIBLE = /\b(commit|push|deploy|publish|release|email|notify)\b/i;

  /* A step that wants the suite red cannot be walked under a suite check: the
     check asks for exit 0, so the step and its own gate contradict each other. */
  const WANTS_FAILURE = /\b(ensure|confirm|verify|reproduce|demonstrate|show|prove)\b[^.]*\b(fail|fails|failing|failure|red)\b/i;

  const READ_HANDS = ['work-read', 'read-file', 'work-list', 'work-search'];
  const LOOK = /\b(open|read|inspect|look|audit|review|list|search|grep|examine|find)\b/i;

  /* A leaf's check is its contract, so the leaf must be able to earn it: a change
     clause, a suite gate and a file check all need to read and write the file
     they are responsible for. Those hands are added when the model's list lacks
     them -- the explicit list still decides every *other* hand a leaf gets. */
  function ensureWorkable(tree, knownHands) {
    const has = (id) => knownHands.indexOf(id) >= 0;
    const repair = (node) => {
      if (node.children && node.children.length) { node.children.forEach(repair); return node; }
      // a code change the task already verifies with its suite is gated by that
      // suite: a judge gives the leaf no stopping condition, so it thrashes
      if (node.check && node.check.type === 'judge' && CHANGE.test(String(node.clause || '')) && has('run-suite')) {
        node.check = { type: 'suite', hand: 'run-suite' };
      }
      const check = node.check || null;
      const changes = CHANGE.test(String(node.clause || ''));
      /* Judge-on-prose: a note/summary leaf gets a file check plus a judge.
         It never replaces the file check, and code leaves never get a lone judge. */
      const prose = /note|paragraph|summary|report|describe|explain/.test(String(node.clause || '').toLowerCase());
      if (prose && check && check.type === 'file' && !check.judgeRubric) {
        check.judgeRubric = 'the prose outside the file satisfies its clause: ' + String(node.clause).slice(0, 100);
      }
      // a file check belongs to a leaf that produces that file. A step that only
      // looks ("open sum.js") can never earn one without writing something it was
      // never asked to write, so its check is dropped and the step stays advisory.
      if (check && check.type === 'file' && !changes && LOOK.test(String(node.clause || ''))) {
        node.check = null;
        return node;
      }
      const gates = !!(check && (check.type === 'suite' || check.type === 'file'));
      if (!changes && !gates) return node;
      let hands = Array.isArray(node.hands) ? node.hands.slice() : [];
      // `read-file` and `work-read` are the same capability; only the work- one
      // is a tool the loop can call, so a plan naming the other can read nothing
      if (has('work-read')) hands = hands.map(id => (id === 'read-file' ? 'work-read' : id));
      if (!hands.some(id => READ_HANDS.indexOf(id) >= 0)) {
        if (has('work-read')) hands.push('work-read');
        else if (has('read-file')) hands.push('read-file');
      }
      if (hands.indexOf('write-file') < 0 && has('write-file')) hands.push('write-file');
      node.hands = hands;
      return node;
    };
    for (const node of tree) repair(node);
    return tree;
  }

  /* Two gates on the same suite in one list: only the last one has work behind
     it. The earlier gate would run against the very tree it is supposed to check
     before anything fixed it, so it is dropped and counted rather than walked. */
  /* Merge empty gates: a leaf that only re-runs a suite the previous leaf's
     check already ran is merged into that leaf instead of spending a subagent. */
  function mergeEmptyGates(tree, counts) {
    const gateWord = /^\s*(run|rerun|re-run|verify|confirm|ensure|check|test|validate)\b/i;
    const walk = (nodes) => {
      const out = [];
      for (const node of nodes) {
        if (node.children && node.children.length) { node.children = walk(node.children); out.push(node); continue; }
        const prev = out[out.length - 1];
        const isGate = node.check && node.check.type === 'suite'
          && (gateWord.test(String(node.clause || '')) || !CHANGE.test(String(node.clause || '')));
        const prevRanSuite = prev && !prev.children.length && prev.check && prev.check.type === 'suite'
          && ((prev.check.hand || 'run-suite') === (node.check.hand || 'run-suite'));
        if (isGate && prevRanSuite) {
          counts.mergedGate = (counts.mergedGate || 0) + 1;
          if (counts.repairs) counts.repairs.push({ rule: 'merge-empty-gate', clause: node.clause, action: 'merged into previous leaf ' + (prev.id || prev.clause) });
          continue;
        }
        out.push(node);
      }
      return out;
    };
    return walk(tree);
  }

  function dropEarlyGates(tree, counts) {
    // a suite-checked leaf that is asked to change code is a change step, not a
    // gate: only a check-only step with nothing behind it is dropped
    const gateWord = /^\s*(run|rerun|re-run|verify|confirm|ensure|check|test|validate)\b/i;
    const isGate = (node) => {
      if (!node.check || node.check.type !== 'suite') return false;
      const clause = String(node.clause || '');
      return gateWord.test(clause) || !CHANGE.test(clause);
    };
    const walk = (nodes) => {
      const lastFor = new Map();
      nodes.forEach((node, index) => {
        if (node.children && node.children.length) return;
        if (isGate(node)) lastFor.set(node.check.hand || 'run-suite', index);
      });
      return nodes.filter((node, index) => {
        if (node.children && node.children.length) { node.children = walk(node.children); return true; }
        if (!isGate(node)) return true;
        if (lastFor.get(node.check.hand || 'run-suite') === index) return true;
        counts.earlyGate += 1;
        if (counts.repairs) counts.repairs.push({ rule: 'drop-early-gate', clause: node.clause, action: 'dropped earlier duplicate gate' });
        return false;
      });
    };
    return walk(tree);
  }

  /* Two leaves changing the same file are one job done twice: the second would
     be asked to rewrite a file the first already fixed, and would either clobber
     it or write nothing. The later one is dropped and counted. */
  const SOURCE_FILE = /\b[\w.-]+\.(?:js|ts|tsx|jsx|py|md|json|txt|css|html)\b/gi;
  function dropDuplicateWriters(tree, counts) {
    const files = (clause) => {
      const found = String(clause || '').match(SOURCE_FILE);
      return found ? found.map(name => name.toLowerCase()) : [];
    };
    const walk = (nodes) => {
      const touched = new Set();
      const out = [];
      for (const node of nodes) {
        if (node.children && node.children.length) { node.children = walk(node.children); out.push(node); continue; }
        const names = files(node.clause).filter(name => CHANGE.test(String(node.clause || '')));
        if (names.length && names.some(name => touched.has(name))) {
          counts.duplicate += 1;
          if (counts.repairs) counts.repairs.push({ rule: 'drop-duplicate-writer', clause: node.clause, action: 'dropped later writer of ' + names[0] });
          continue;
        }
        names.forEach(name => touched.add(name));
        out.push(node);
      }
      return out;
    };
    return walk(tree);
  }

  /* Remove leaves that cannot be a step: one whose action no hand can perform,
     and one left with no check at all (an inspection step nothing can gate on).
     A parent left with no children becomes the leaf its own check describes. */
  function pruneUnworkable(tree, repairs) {
    const counts = { impossible: 0, unchecked: 0, judged: 0 };
    const note = (rule, clause, action) => { if (Array.isArray(repairs)) repairs.push({ rule, clause, action }); };
    const prune = (nodes) => {
      const out = [];
      for (const node of nodes) {
        if (node.children && node.children.length) {
          const kids = prune(node.children);
          if (kids.length) { out.push(Object.assign({}, node, { children: kids })); continue; }
          if (IMPOSSIBLE.test(String(node.clause || ''))) { counts.impossible += 1; note('drop-impossible', node.clause, 'dropped (no hand can commit/push/deploy)'); continue; }
          out.push({ clause: node.clause, children: [], hands: (node.hands || []).slice(), check: node.check || defaultCheckFor(node.clause) });
          continue;
        }
        if (IMPOSSIBLE.test(String(node.clause || '')) || WANTS_FAILURE.test(String(node.clause || ''))) {
          counts.impossible += 1;
          note('drop-impossible', node.clause, 'dropped (impossible or wants the suite red)');
          continue;
        }
        if (!node.check) { counts.unchecked += 1; note('drop-unchecked', node.clause, 'dropped (no check)'); continue; }
        // a model grading a model is not evidence: a step with only a judge has
        // nothing a run can stand on, so an invented plan does not get one
        if (node.check.type === 'judge') { counts.judged += 1; note('drop-judged', node.clause, 'dropped (judge-only)'); continue; }
        out.push(node);
      }
      return out;
    };
    return { tree: prune(tree), impossible: counts.impossible, unchecked: counts.unchecked };
  }

  function defaultHandsFor(clause, knownHands) {
    const text = String(clause || '').toLowerCase();
    const out = [];
    const has = (id) => knownHands.indexOf(id) >= 0;
    const changes = CHANGE.test(text);
    if (/test|suite|pass|green|red/.test(text)) {
      if (has('run-suite')) out.push('run-suite');
    }
    if (changes) {
      if (has('work-read')) out.push('work-read');
      else if (has('read-file')) out.push('read-file');
    } else if (/read|inspect|look|audit|check/.test(text)) {
      if (has('work-read')) out.push('work-read');
      else if (has('read-file')) out.push('read-file');
    }
    if (/search|find|grep/.test(text)) {
      if (has('work-search')) out.push('work-search');
    }
    if (/list|folder|dir/.test(text)) {
      if (has('work-list')) out.push('work-list');
    }
    if (changes) {
      if (has('write-file')) out.push('write-file');
    }
    return out.slice(0, 3);
  }

  /* Validate one model answer. Returns { ok, tree, droppedHands, droppedClauses, reason }.
   * tree here is still unclipped and without ids; clipping happens once, below. */
  function validateAnswer(parsed, knownHands) {
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.nodes)) {
      return { ok: false, reason: 'answer has no nodes array' };
    }
    let droppedHands = 0;
    let droppedClauses = 0;
    const cleanNode = (raw) => {
      if (!raw || typeof raw !== 'object') { droppedClauses++; return null; }
      const clause = asOneClause(raw.clause);
      if (!clause) { droppedClauses++; return null; }
      const hands = Array.isArray(raw.hands) ? raw.hands : [];
      const kept = [];
      for (const h of hands) {
        const id = String(h);
        if (knownHands.indexOf(id) >= 0) {
          if (kept.indexOf(id) < 0) kept.push(id);
        } else {
          droppedHands++;
        }
      }
      const check = normaliseCheck(raw.check) || defaultCheckFor(clause);
      const kids = Array.isArray(raw.children) ? raw.children : [];
      const children = [];
      for (const kid of kids) {
        // One level of nesting inline; deeper levels are validated recursively.
        const cleaned = cleanDeep(kid);
        if (cleaned) children.push(cleaned);
      }
      return { clause, children, hands: kept.length ? kept : defaultHandsFor(clause, knownHands), check };
    };
    const cleanDeep = (raw) => {
      if (!raw || typeof raw !== 'object') { droppedClauses++; return null; }
      const clause = asOneClause(raw.clause);
      if (!clause) { droppedClauses++; return null; }
      const hands = Array.isArray(raw.hands) ? raw.hands : [];
      const kept = [];
      for (const h of hands) {
        const id = String(h);
        if (knownHands.indexOf(id) >= 0) {
          if (kept.indexOf(id) < 0) kept.push(id);
        } else {
          droppedHands++;
        }
      }
      const check = normaliseCheck(raw.check) || defaultCheckFor(clause);
      const kids = Array.isArray(raw.children) ? raw.children : [];
      const children = [];
      for (const kid of kids) {
        const cleaned = cleanDeep(kid);
        if (cleaned) children.push(cleaned);
      }
      return { clause, children, hands: kept.length ? kept : defaultHandsFor(clause, knownHands), check };
    };
    const tree = [];
    for (const raw of parsed.nodes) {
      const cleaned = cleanNode(raw);
      if (cleaned) tree.push(cleaned);
    }
    if (!tree.length) return { ok: false, reason: 'no usable nodes after validation', droppedHands, droppedClauses };
    return { ok: true, tree, droppedHands, droppedClauses };
  }

  function countLeaves(nodes) {
    let total = 0;
    for (const n of nodes) total += n.children && n.children.length ? countLeaves(n.children) : 1;
    return total;
  }

  function countNodes(nodes) {
    let total = 0;
    for (const n of nodes) total += 1 + countNodes((n.children) || []);
    return total;
  }

  function clipTree(tree, limits) {
    let clipped = 0;
    const clipWidth = (nodes, depth) => {
      const out = [];
      for (const node of nodes) {
        if (depth >= limits.maxDepth) {
          // Depth clip: keep the clause as a leaf at the cap; children are cut.
          if (node.children && node.children.length) clipped += countNodes([node]) - 1;
          out.push({ clause: node.clause, children: [], hands: node.hands, check: node.check });
          continue;
        }
        let kids = Array.isArray(node.children) ? node.children : [];
        if (kids.length > limits.maxWidth) {
          clipped += kids.length - limits.maxWidth;
          kids = kids.slice(0, limits.maxWidth);
        }
        out.push({ clause: node.clause, children: clipWidth(kids, depth + 1), hands: node.hands, check: node.check });
      }
      return out;
    };
    let kept = clipWidth(tree, 0);
    // Leaf clip: breadth-first, keep the first maxLeaves leaves, drop the rest.
    let leaves = countLeaves(kept);
    if (leaves > limits.maxLeaves) {
      let budget = limits.maxLeaves;
      const prune = (nodes) => {
        const out = [];
        for (const node of nodes) {
          if (budget <= 0) { clipped += countLeaves([node]); continue; }
          if (!node.children || !node.children.length) {
            if (budget > 0) { budget--; out.push(node); }
            else { clipped++; }
          } else {
            const kids = prune(node.children);
            // A parent whose children were all cut becomes a leaf itself.
            if (!kids.length) {
              if (budget > 0) { budget--; out.push({ clause: node.clause, children: [], hands: node.hands, check: node.check }); }
              else { clipped++; }
            } else {
              out.push({ clause: node.clause, children: kids, hands: [], check: node.check });
            }
          }
        }
        return out;
      };
      kept = prune(kept);
    }
    return { tree: kept, clipped };
  }

  function assignIds(tree) {
    const assign = (nodes, prefix) => {
      nodes.forEach((node, i) => {
        node.id = prefix ? prefix + '-' + i : 'n' + i;
        if (node.children && node.children.length) assign(node.children, node.id);
      });
    };
    assign(tree, '');
    return tree;
  }

  function fromParseBrief(parsed, knownHands) {
    const convert = (nodes) => nodes.map((n) => {
      const clause = asOneClause(n.clause);
      const kids = Array.isArray(n.children) ? convert(n.children) : [];
      const leaf = !kids.length;
      return {
        clause,
        children: kids,
        hands: leaf ? defaultHandsFor(clause, knownHands) : [],
        check: leaf ? defaultCheckFor(clause) : null
      };
    }).filter((n) => n.clause);
    return convert(parsed || []);
  }

  const WORKED_EXAMPLES =
    'Worked example 1 (fix plus note): {"nodes":[{"clause":"fix the mean function in sum.js so the test suite passes","children":[],"hands":["work-read","write-file","run-suite"],"check":{"type":"suite","hand":"run-suite"}},{"clause":"write a one-paragraph note on the fix in note.md","children":[],"hands":["write-file"],"check":{"type":"file","path":"note.md","judgeRubric":"the note explains the fix in one paragraph"}}]}. ' +
    'Worked example 2 (two-file change): {"nodes":[{"clause":"fix parser.js so malformed input is rejected","children":[],"hands":["work-read","write-file"],"check":{"type":"suite","hand":"run-suite"}},{"clause":"update docs/parser.md with the new behaviour","children":[],"hands":["work-read","write-file"],"check":{"type":"suite","hand":"run-suite"}},{"clause":"write a summary of the changes in summary.md","children":[],"hands":["write-file"],"check":{"type":"file","path":"summary.md","judgeRubric":"the summary names both files changed"}}]}. ';

  function plannerPrompt(task, knownHands, limits, extra) {
    return 'You shred a task into a tree. Reply with JSON only: ' +
      '{"nodes":[{"clause":"...","children":[],"hands":[...],"check":{"type":"suite|file|judge",...}}]}. ' +
      'Rules: at most ' + limits.maxDepth + ' deep, at most ' + limits.maxWidth +
      ' children per node, at most ' + limits.maxLeaves + ' leaves. ' +
      'hands must come from [' + knownHands.join(', ') + ']. ' +
      'A check is {"type":"suite","hand":"run-suite"} to run the tests, ' +
      '{"type":"file","path":"note.md"} for a file that must exist and be non-empty, ' +
      'or {"type":"judge","rubric":"one line"} as a last resort. ' +
      'Prefer suite, then file, then judge. A prose leaf (a note, a summary) gets a file check PLUS a judgeRubric, and must pass both; a judge is never the only check on a leaf that changes code. ' +
      WORKED_EXAMPLES +
      (extra ? String(extra) + ' ' : '') +
      'Task: ' + String(task);
  }

  async function resolveAsk(deps, model) {
    if (model && typeof model === 'object' && typeof model.ask === 'function') {
      return (system, user, schema) => model.ask(system, user, schema);
    }
    if (deps && typeof deps.askModel === 'function') {
      const name = typeof model === 'string' && model ? model : DEFAULT_MODEL;
      return (system, user, schema) => deps.askModel(name, system, user, schema);
    }
    if (typeof askModel === 'function') {
      const name = typeof model === 'string' && model ? model : DEFAULT_MODEL;
      return (system, user, schema) => askModel(name, system, user, schema);
    }
    try {
      if (typeof globalThis !== 'undefined' && typeof globalThis.askModel === 'function') {
        const name = typeof model === 'string' && model ? model : DEFAULT_MODEL;
        return (system, user, schema) => globalThis.askModel(name, system, user, schema);
      }
    } catch (e) { /* no global client */ }
    return null;
  }

  /**
   * planTask(model, task, limits, deps) -> { tree, meta }.
   * model: name string, or scripted { ask } in tests. deps: { askModel,
   * parseBrief, knownHands, log }. Never throws on a bad model answer: after
   * two failed validations it falls back to parseBrief with meta.fallback true.
   */
  async function planTask(model, task, limits, deps) {
    const opts = deps || {};
    const knownHands = Array.isArray(opts.knownHands) && opts.knownHands.length ? opts.knownHands : KNOWN_HANDS;
    const lim = normsLimits(limits);
    const parseBrief = getParseBrief(opts);
    if (!parseBrief) throw new Error('planner needs parseBrief (pass deps.parseBrief)');
    const modelName = typeof model === 'string' && model ? model : (model && model.name) || DEFAULT_MODEL;
    const log = typeof opts.log === 'function' ? opts.log : function () {};
    const text = String(task == null ? '' : task);
    if (!text.trim()) throw new Error('planner needs a non-empty task');

    const base = parseBrief(text) || [];
    const hasStructure = base.some((n) => n.children && n.children.length);
    const ask = await resolveAsk(opts, model);
    if (!ask) throw new Error('planner needs a model client (pass deps.askModel or a scripted { ask })');

    let validated = null;
    let droppedHands = 0;
    let droppedClauses = 0;
    let failures = 0;
    let noKey = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      let parsed;
      try {
        parsed = await ask('You shred tasks into trees. Reply with JSON only.', plannerPrompt(text, knownHands, lim), PLAN_SCHEMA);
      } catch (e) {
        failures++;
        log('planner attempt ' + (attempt + 1) + ' failed: ' + (e && e.message ? e.message : e));
        // No key (401): asking again cannot help. Plan from the brief at once.
        if (e && e.status === 401) { noKey = true; break; }
        continue;
      }
      const v = validateAnswer(parsed, knownHands);
      droppedHands += v.droppedHands || 0;
      droppedClauses += v.droppedClauses || 0;
      if (v.ok) { validated = v; break; }
      failures++;
      log('planner attempt ' + (attempt + 1) + ' invalid: ' + v.reason);
    }

    /* Plan visibility: the raw model answer and every repair are kept. */
    const rawPlan = validated ? JSON.parse(JSON.stringify(validated.tree)) : null;
    const repairs = [];
    const repairPipeline = (rawTree) => {
      const t = JSON.parse(JSON.stringify(rawTree));
      ensureWorkable(t, knownHands);
      const pruned = hasStructure
        ? { tree: t, impossible: 0, unchecked: 0, judged: 0, earlyGate: 0, duplicate: 0, mergedGate: 0 }
        : pruneUnworkable(t, repairs);
      pruned.earlyGate = 0;
      pruned.duplicate = 0;
      pruned.mergedGate = 0;
      pruned.repairs = repairs;
      let out = dropEarlyGates(pruned.tree, pruned);
      out = mergeEmptyGates(out, pruned);
      out = dropDuplicateWriters(out, pruned);
      return { tree: out, pruned };
    };

    let tree;
    let fallback = false;
    if (hasStructure) {
      // A typed outline wins: the structure comes from parseBrief, the model
      // may only fill in leaves (hands/checks matched by clause).
      tree = fromParseBrief(base, knownHands);
      if (validated) {
        const byClause = new Map();
        const index = (nodes) => {
          for (const n of nodes) {
            if (!byClause.has(n.clause.toLowerCase())) byClause.set(n.clause.toLowerCase(), n);
            if (n.children && n.children.length) index(n.children);
          }
        };
        index(validated.tree);
        const fill = (nodes) => {
          for (const n of nodes) {
            if (!n.children || !n.children.length) {
              const match = byClause.get(String(n.clause).toLowerCase());
              if (match) {
                if (match.hands && match.hands.length) n.hands = match.hands;
                if (match.check) n.check = match.check;
              }
            } else fill(n.children);
          }
        };
        fill(tree);
      }
    } else if (validated) {
      tree = validated.tree;
    } else {
      fallback = true;
      log('planner fallback: using parseBrief after two failed validations');
      tree = fromParseBrief(base.length ? base : [{ clause: text.trim(), children: [] }], knownHands);
    }

    // a typed outline is the person's structure and is kept; a plan the model
    // invented is held to what a run can actually verify
    let piped;
    if (hasStructure || !validated) {
      piped = repairPipeline(tree);
    } else {
      piped = repairPipeline(tree);
      /* Know when to give up on a plan: repair removing >half the leaves, or
         leaving no code-changing leaf when the task asks for a change, rejects
         the plan. Re-plan once with the reason, then fall back to parseBrief. */
      const rawLeaves = countLeaves(rawPlan || []);
      const keptLeaves = countLeaves(piped.tree);
      const asksChange = CHANGE.test(text);
      const hasChangeLeaf = (nodes) => nodes.some(n => (n.children && n.children.length ? hasChangeLeaf(n.children) : CHANGE.test(String(n.clause || ''))));
      const reason = keptLeaves * 2 < rawLeaves
        ? 'repair removed more than half the leaves (' + rawLeaves + ' -> ' + keptLeaves + ')'
        : (asksChange && !hasChangeLeaf(piped.tree) ? 'no code-changing leaf remains' : '');
      if (reason && rawLeaves > 0) {
        log('planner rejected plan: ' + reason + '; re-planning once');
        repairs.push({ rule: 'reject-plan', clause: text, action: reason + '; re-planned once' });
        let replanned = null;
        try {
          const parsed = await ask('You shred tasks into trees. Reply with JSON only.',
            plannerPrompt(text, knownHands, lim, 'Previous plan rejected: ' + reason + '. Keep at least half the leaves and include a code-changing leaf.'), PLAN_SCHEMA);
          const v = validateAnswer(parsed, knownHands);
          if (v.ok) replanned = v;
        } catch (e) { log('planner re-plan failed: ' + (e && e.message ? e.message : e)); }
        if (replanned) {
          piped = repairPipeline(replanned.tree);
        } else {
          fallback = true;
          log('planner fallback: re-plan also failed, using parseBrief');
          piped = repairPipeline(fromParseBrief(base.length ? base : [{ clause: text.trim(), children: [] }], knownHands));
        }
      }
    }
    const pruned = piped.pruned;
    tree = piped.tree;
    if (!tree.length) {
      fallback = true;
      tree = fromParseBrief([{ clause: text.trim(), children: [] }], knownHands);
      ensureWorkable(tree, knownHands);
    }

    const clipped = clipTree(tree, lim);
    assignIds(clipped.tree);
    return {
      tree: clipped.tree,
      meta: {
        model: modelName,
        limits: lim,
        fallback,
        noKey,
        typedOutline: hasStructure,
        droppedUnknownHands: droppedHands,
        droppedEmptyClauses: droppedClauses,
        clipped: clipped.clipped,
        droppedImpossibleSteps: pruned.impossible,
        droppedUncheckedSteps: pruned.unchecked,
        droppedJudgedSteps: pruned.judged,
        droppedEarlyGates: pruned.earlyGate,
        droppedDuplicateSteps: pruned.duplicate,
        mergedEmptyGates: pruned.mergedGate || 0,
        leaves: countLeaves(clipped.tree),
        rawPlan,
        repairedPlan: JSON.parse(JSON.stringify(clipped.tree)),
        repairs
      }
    };
  }

  return {
    DEFAULT_MODEL, DEFAULT_LIMITS, KNOWN_HANDS, SUITE_HANDS, PLAN_SCHEMA,
    planTask, normaliseCheck, defaultCheckFor, defaultHandsFor, validateAnswer, clipTree,
    ensureWorkable, pruneUnworkable, dropEarlyGates, dropDuplicateWriters, mergeEmptyGates
  };
});
