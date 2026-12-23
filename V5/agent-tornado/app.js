/* app.js -- the page's own wiring: state, the composer, the controls, the fix
 * tab and boot(). It was the inline <script> in index.html; it is a file now so
 * the page can carry a Content-Security-Policy that allows scripts from this
 * bridge only, and no inline code at all -- an injected <script> has nowhere to run.
 *
 * Loaded last by index.html, after every module it calls.
 */
'use strict';

/* =========================================================================
   1. the workspace, and the simulation it drives
   The model -- agents, traits, spawn/cull economics, coaching, the epoch loop --
   lives in tornado.js and knows nothing about this page. The four concerns that
   have an interface of their own were peeled out the same way and loaded above
   this script, each served by the bridge exactly as tornado.js is:

     tornado.js  the simulation
     stage.js    the canvas: the camera and the funnel
     bridge.js   the hands: the tool registry and the bridge client
     loop.js     the repair loop: the model in the loop, one scratch copy
     plan.js     the plan: the brief's leaves and running them
     panels.js   the panes and the transcript

   What is left in this file is the shell and the wiring: state, the crew's seam
   to the model, the hud, the keyboard, the palette and boot. Every module shares
   one global script scope, which is what keeps the harness and the browser
   running the same code.
   ========================================================================= */

const SPEEDS = [0, 1, 4, 12];
const SPEED_LABEL = ['hold', '1×', '4×', '12×'];
/* The tab order, in one place: the palette, the ⌘-digits and the [ ] cycle all
   walk this list, so a new pane cannot be reachable from one and not the others. */
const TAB_NAMES = ['task', 'crew', 'hands', 'log', 'fix', 'shred'];

/* Taken from the model rather than reimplemented, so a drawn agent and a
   simulated one cannot disagree about their own arithmetic. */
const { TAU, clamp, lerp, hash } = Tornado;

/* matchHands is the one thing the model cannot know; onLog is the only thing it
   reports. Everything else it needs is inside itself. */
const tornado = Tornado.create({
  matchHands: clause => bindHands(clause),
  onLog: (kind, text) => logEvent(kind, text)
});

/* =========================================================================
   2. element helpers
   Text goes in through textContent, never innerHTML -- tool output is
   arbitrary text from the machine and must never be parsed as markup.
   ========================================================================= */

const $ = id => document.getElementById(id);
function el(tag, props, kids) {
  const node = document.createElement(tag);
  if (props) for (const key of Object.keys(props)) {
    const value = props[key];
    if (value === undefined || value === null) continue;
    if (key === 'text') node.textContent = String(value);
    else if (key === 'class') node.className = value;
    else if (key === 'style') Object.assign(node.style, value);
    // a handler is a listener, never an attribute: a string in onclick is inline
    // code, which the CSP refuses, and a value from outside must not become one
    else if (/^on[a-z]+$/.test(key)) { if (typeof value === 'function') node.addEventListener(key.slice(2), value); }
    else if (key in node) node[key] = value;
    else node.setAttribute(key, String(value));
  }
  if (kids) for (const kid of kids) if (kid) node.append(kid);
  return node;
}
const clear = node => { while (node.firstChild) node.removeChild(node.firstChild); };

/* =========================================================================
   3. storage -- optional, never fatal
   ========================================================================= */

const storage = (() => {
  try { return typeof localStorage === 'undefined' ? null : localStorage; }
  catch (error) { return null; }
})();
const STORE_KEY = 'agent-tornado/v1';

function saveUi() {
  if (!storage) return;
  try {
    storage.setItem(STORE_KEY, JSON.stringify({
      brief: tornado.brief, speedIndex: state.speedIndex, tab: uiState.tab,
      rail: uiState.rail, panel: uiState.panel, panelW: uiState.panelW,
      useLlm: ui.$useLlm ? ui.$useLlm.checked : false,
      model: ui.$model ? ui.$model.value : null
    }));
  } catch (error) { /* a full or blocked store is not worth a crash */ }
}
function loadUi() {
  if (!storage) return null;
  try { return JSON.parse(storage.getItem(STORE_KEY) || 'null'); }
  catch (error) { return null; }
}

/* =========================================================================
   4. state
   ========================================================================= */

/* What the workspace owns. The crew, its epoch and its stats are the run's, in
   tornado.js -- keeping them here as well is how two copies start to disagree. */
const state = {
  speed: 0, speedIndex: 0, paused: false, time: 0,
  width: 0, height: 0, dpr: 1, grainScale: 3,
  field: new Uint8ClampedArray(0), windX: 0, windY: 0,
  pointerX: 0, pointerY: 0, pointerAt: 0, selected: null,
  building: false, history: [],
  view: { x: 0, y: 0, z: 1 }
};

const uiState = { tab: 'task', rail: true, panel: true, panelW: 392, filtered: [], follow: false };

/* The panel may never squeeze the canvas below a workable width, and on a small
   window a naive [min, max] pair inverts — which silently pins the panel and
   leaves a sliver of canvas. Deriving max from the minimum keeps the range
   ordered at every viewport. */
const PANEL_MIN = 260;
const PANEL_MAX = 760;
const CANVAS_MIN = 360;
const RAIL_W = 232;

function clampPanelWidth(wanted, viewport = innerWidth) {
  const max = Math.max(PANEL_MIN, Math.min(PANEL_MAX, viewport - RAIL_W - CANVAS_MIN));
  return Math.round(clamp(wanted, PANEL_MIN, max));
}

/* One setter for the width, because a stored width must not override the layout.
   What is remembered is the width you asked for; what is applied is that width
   clamped to what this window can spare. Keeping the two separate matters: a
   window squeezed once to 385px would otherwise persist a 260px panel and you
   would never get your layout back on a large display. */
function setPanelWidth(wanted, viewport = innerWidth) {
  uiState.panelW = Math.round(clamp(wanted, PANEL_MIN, PANEL_MAX));
  const applied = clampPanelWidth(uiState.panelW, viewport);
  document.documentElement.style.setProperty('--panel', applied + 'px');
  return applied;
}

const BAYER = [0,8,2,10,12,4,14,6,3,11,1,9,15,7,13,5];
const ctx = $('stage').getContext('2d');
const grain = document.createElement('canvas');
const grainCtx = grain.getContext('2d');

/* =========================================================================
   5. the crew -- the seam between the model and the workspace
   The run in tornado.js builds the crew and evolves it. These three functions
   are where that meets the page: one clause to its hands, one build to
   everything the workspace has to say about it, and one epoch to what was
   selected when the cull ran.
   ========================================================================= */

/* A clause finds its hands by matching the tool's declared `matches` words. It is
   deliberately dumb and legible: if you want a hand to fire, say the word. The most
   specific word wins, so a tool is chosen for what it is rather than for the order
   the bridge happened to list it in; the run keeps the first few of the result. */
function bindHands(clause) {
  const words = String(clause).toLowerCase();
  const scored = [];
  for (const tool of tools.list) {
    let best = 0;
    for (const word of tool.matches) {
      if (words.includes(word) && word.length > best) best = word.length;
    }
    if (best) scored.push({ id: tool.id, best });
  }
  scored.sort((a, b) => b.best - a.best);
  return scored.map(entry => entry.id);
}

/* `saved` is only ever set by a resume: the plan of the run being picked back up. */
function build(text, roles = null, source = 'local', saved = null) {
  const { roots, leaves, depth, truncated } = tornado.build(text, roles);
  select(null);
  renderRoots();
  buildPlan(source, saved);
  ui.$brief && (ui.$brief.textContent = tornado.brief);
  const readout = `plan ${leaves} leaves · ${roots} roots · depth ${depth}`
    + (truncated ? ` · ${truncated} cut by the budget` : '');
  setStatus(`${readout} · the brief is walked, the frontier is earned`);
  recordBuild(text, `${roots} roots · ${leaves} leaves`, source);
  logEvent('build', `${leaves} leaves in ${roots} roots from "${tornado.brief.slice(0, 60)}" via ${source}`);
  updateHud();
  dirty.crew = dirty.roots = dirty.plan = true;
}

/* The run reports a cull by the crew no longer containing the agent, so this is
   where that becomes something the workspace shows. */
function stepEpoch(dt) {
  tornado.step(dt);
  if (state.selected && !tornado.agents.includes(state.selected)) select(null);
}

async function runBuild(text) {
  if (state.building) return;
  state.building = true;
  ui.$build.disabled = true;
  ui.$build.textContent = '…';
  ui.$prompt.value = '';
  growComposer();
  let brief = text;
  let source = 'local';
  try {
    if (ui.$useLlm.checked) {
      setStatus(`asking ${modelLabel()}…`);
      // the model answers with an outline, which is built like a typed one
      brief = await decomposeBrief(text, currentModel());
      source = modelLabel();
    }
    build(brief, null, source);
  } catch (error) {
    setStatus(error.name === 'AbortError' ? 'the model timed out · built locally' : error.message + ' · built locally');
    build(text, null, 'local fallback');
  } finally {
    state.building = false;
    ui.$build.disabled = false;
    ui.$build.textContent = 'build';
    ui.$prompt.focus();
  }
}

function reset() {
  tornado.clear();
  state.paused = false;
  state.speedIndex = 0; state.speed = 0;
  select(null);
  state.view = { x: 0, y: 0, z: 1 };
  // The plan belongs to the run, so clearing the run clears it -- otherwise the
  // next reload would resurrect the run you just cleared.
  plan = [];
  clearSavedRun();
  ui.$prompt.value = '';
  growComposer();
  ui.$brief && (ui.$brief.textContent = 'no brief yet');
  setStatus('describe a job to build its agents');
  updateHud();
  dirty.crew = dirty.roots = dirty.plan = true;
  logEvent('run', 'cleared');
}

/* =========================================================================
   6. hud
   ========================================================================= */

function updateHud() {
  const s = tornado.stats;
  $('chip-agents').textContent = tornado.agents.length;
  $('chip-depth').textContent = s.maxDepth;
  $('chip-epoch').textContent = Math.round(tornado.epoch);
  $('chip-fit').textContent = s.meanFit.toFixed(2);
  $('throughput').textContent = s.throughput.toFixed(0);
  $('agent-count').textContent = tornado.agents.length;
  $('max-depth').textContent = s.maxDepth;
  $('epoch').textContent = Math.round(tornado.epoch);
  $('mean-fit').textContent = s.meanFit.toFixed(2);
  $('spawns').textContent = s.spawns.toLocaleString();
  $('culls').textContent = s.culls.toLocaleString();
  $('coaches').textContent = s.coaches;
  $('efficiency').textContent = s.efficiency.toFixed(2);
  // The spawn/cull counts are the evidence that the recursion is doing work, so
  // they only appear once there is a crew to have raised them.
  const roots = tornado.agents.filter(a => a.depth === 0).length;
  const summary = $('crew-summary');
  clear(summary);
  if (!roots) {
    summary.append(document.createTextNode('no brief yet'));
  } else {
    summary.append(
      document.createTextNode(`${roots} root${roots === 1 ? '' : 's'} · deepest ${s.maxDepth} · `),
      el('b', { text: s.spawns.toLocaleString() }), document.createTextNode(' raised, '),
      el('b', { text: s.culls.toLocaleString() }), document.createTextNode(' culled')
    );
  }
}

function setStatus(text, busy) {
  ui.$status.textContent = text;
  ui.$status.dataset.busy = busy ? '1' : '';
}

/* =========================================================================
   7. event log
   ========================================================================= */

const events = [];
const dirty = { crew: true, log: true, roots: true, plan: true, tools: true, calls: true, recent: true, runs: true, fix: true, shred: true };

/* The shred tab's state: a planned tree, the record's leaves, and the run flags. */
const shred = { running: false, leaves: [], status: 'nothing has run yet', tree: null, abort: null };
let crewHover = false;

function logEvent(kind, text) {
  events.unshift({ at: Date.now(), kind, text });
  if (events.length > 400) events.length = 400;
  dirty.log = true;
}

function stamp(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

/* =========================================================================
   8. selection and breadcrumbs
   ========================================================================= */

function select(agent) {
  state.selected = agent || null;
  const chip = $('selected');
  if (agent) {
    const lineage = agent.name.split('.');
    const label = lineage.length > 3 ? '…' + lineage.slice(-3).join('.') : agent.name;
    chip.textContent = `${label}  d${agent.depth}  fit ${agent.fit.toFixed(2)}`
      + `  ceiling ${agent.ceiling.toFixed(2)}${agent.hands.length ? '  hands ' + agent.hands.join(',') : ''}`;
  } else {
    chip.textContent = '';
  }
  dirty.crew = true;
}

function followSelection() {
  if (!state.selected) return;
  uiState.follow = true;
  toast('following — drag to break, 0 to reset');
}

/* Keep the selected agent inside the viewport without hijacking the pointer. */
function followCamera() {
  if (!uiState.follow || !state.selected) return;
  const target = { x: state.width / 2 - state.selected.wx * state.view.z,
                   y: state.height / 2 - state.selected.wy * state.view.z };
  state.view.x = lerp(state.view.x, target.x, 0.08);
  state.view.y = lerp(state.view.y, target.y, 0.08);
}

/* =========================================================================
   9. palette
   ========================================================================= */

const COMMANDS = [
  { id: 'build', label: 'Build the crew from the brief', hint: 'enter', run: () => submitComposer() },
  { id: 'pause', label: 'Pause / resume the run', hint: 'space', run: () => togglePause() },
  { id: 'reset', label: 'Reset the run', hint: '', run: () => reset() },
  { id: 'speed-up', label: 'Run speed up', hint: '→', run: () => setSpeedIndex(state.speedIndex + 1) },
  { id: 'speed-down', label: 'Run speed down', hint: '←', run: () => setSpeedIndex(state.speedIndex - 1) },
  { id: 'tab-task', label: 'Panel: task', hint: '⌘1', run: () => setTab('task') },
  { id: 'tab-crew', label: 'Panel: crew', hint: '⌘2', run: () => setTab('crew') },
  { id: 'tab-hands', label: 'Panel: hands', hint: '⌘3', run: () => setTab('hands') },
  { id: 'tab-log', label: 'Panel: log', hint: '⌘4', run: () => setTab('log') },
  { id: 'tab-fix', label: 'Panel: fix', hint: '⌘5', run: () => setTab('fix') },
  { id: 'fix-run', label: 'Run the repair loop', hint: '', run: () => runFix() },
  { id: 'rail', label: 'Toggle the telemetry rail', hint: '⌘B', run: () => toggleRail() },
  { id: 'panel', label: 'Toggle the side panel', hint: '⌘J', run: () => togglePanel() },
  { id: 'rescan', label: 'Rescan the hands folder', hint: 'r', run: () => rescanHands() },
  { id: 'dry', label: 'Dry run the plan', hint: '', run: () => runPlan(true) },
  { id: 'execute', label: 'Execute the plan', hint: '', run: () => runPlan(false) },
  { id: 'propose', label: 'Propose plan arguments with the model', hint: '', run: () => proposePlan(currentModel()) },
  { id: 'deepest', label: 'Select the deepest agent', hint: '', run: () => {
      const deepest = tornado.agents.slice().sort((a, b) => b.depth - a.depth)[0];
      if (deepest) { select(deepest); followSelection(); } else toast('no crew yet');
    } },
  { id: 'camera', label: 'Reset the camera', hint: '0', run: () => { state.view = { x: 0, y: 0, z: 1 }; uiState.follow = false; } },
  { id: 'export', label: 'Export this run as JSON', hint: '', run: () => exportRun() },
  { id: 'import', label: 'Import a run from JSON', hint: '', run: () => importRun() },
  { id: 'keys', label: 'Show the keyboard map', hint: '?', run: () => toggleKeys() }
];

let paletteItems = [];
let paletteIndex = 0;

function openPalette() {
  $('palette').classList.add('open');
  $('palette-input').value = '';
  $('palette-input').focus();
  renderPalette('');
}

function closePalette() { $('palette').classList.remove('open'); }

/* subsequence match with a bonus for consecutive hits, which is what makes
   "rb" find "Reset the run" instead of nothing */
function fuzzy(needle, haystack) {
  if (!needle) return 1;
  const n = needle.toLowerCase(), h = haystack.toLowerCase();
  let score = 0, hi = 0, streak = 0;
  for (const char of n) {
    const at = h.indexOf(char, hi);
    if (at < 0) return 0;
    streak = at === hi ? streak + 1 : 0;
    score += 1 + streak;
    hi = at + 1;
  }
  return score;
}

function renderPalette(query) {
  const items = [];
  for (const command of COMMANDS) {
    const score = fuzzy(query, command.label);
    if (score > 0) items.push({ kind: 'command', label: command.label, hint: command.hint, score, run: command.run });
  }
  for (const tool of tools.list) {
    const score = fuzzy(query, `${tool.name} ${tool.id}`);
    if (score > 0) {
      items.push({
        kind: tool.kind, label: `${tool.name}`, hint: tool.id, score: score * 0.9,
        run: () => runHandAlone(tool)
      });
    }
  }
  items.sort((a, b) => b.score - a.score);
  paletteItems = items.slice(0, 40);
  paletteIndex = 0;
  const node = $('palette-list');
  clear(node);
  if (!paletteItems.length) { node.append(el('p', { class: 'note', text: 'nothing matches' })); return; }
  paletteItems.forEach((item, index) => {
    const row = el('div', { class: 'item', 'aria-selected': String(index === paletteIndex) }, [
      el('span', { class: 'name', text: item.label }),
      el('span', { class: 'meta', text: item.hint || '' })
    ]);
    row.addEventListener('click', () => { closePalette(); item.run(); });
    node.append(row);
  });
}

function movePalette(delta) {
  if (!paletteItems.length) return;
  paletteIndex = (paletteIndex + delta + paletteItems.length) % paletteItems.length;
  const rows = $('palette-list').querySelectorAll('.item');
  rows.forEach((row, index) => row.setAttribute('aria-selected', String(index === paletteIndex)));
}

/* =========================================================================
   10. toasts, keys overlay, confirm
   ========================================================================= */

let toastTimer = null;
function toast(text) {
  const node = $('toast');
  node.textContent = text;
  node.classList.add('open');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('open'), 2600);
}

function toggleKeys() { $('keys').classList.toggle('open'); }

/* =========================================================================
   11. export / import
   ========================================================================= */

/* The run's own record, built by the module that owns the plan: what you export
   is byte-for-byte what the bridge was last told, so the file and the resume
   cannot disagree about what happened. */
function exportRun() {
  const payload = runRecord();
  try {
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = el('a', { href: url, download: `agent-tornado-${Date.now()}.json` });
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    toast('run exported');
  } catch (error) { toast('export failed: ' + error.message); }
}

/* A file is not a person. The plan is rebuilt from the imported brief exactly as
   any build is, so the hands come from this machine's own manifests, never from
   the file; the file may only fill in argument values the hand declares, and
   every value it fills in is marked as not yours, so the plan asks before
   running it. Returns how many values were taken. */
function adoptImportedArgs(steps) {
  let taken = 0;
  plan.forEach((step, index) => {
    const from = steps[index];
    if (!step.tool || !from || typeof from !== 'object' || from.clause !== step.clause) return;
    if (!from.args || typeof from.args !== 'object') return;
    for (const name of Object.keys(step.args)) {
      const value = from.args[name];
      if (!Object.prototype.hasOwnProperty.call(from.args, name)) continue;
      if (value !== null && typeof value === 'object') continue;  // a value, never a structure
      if (value === undefined || value === '' || value === step.args[name]) continue;
      step.args[name] = value;
      if (!step.proposed.includes(name)) step.proposed.push(name);
      taken++;
    }
  });
  dirty.plan = true;
  persistRun();
  return taken;
}

function importRun() {
  const input = el('input', { type: 'file', accept: '.json,application/json' });
  input.addEventListener('change', async () => {
    const file = input.files && input.files[0];
    if (!file) return;
    try {
      const payload = JSON.parse(await file.text());
      if (payload.kind !== 'agent-tornado-run') throw new Error('not an agent-tornado run');
      ui.$prompt.value = payload.brief || '';
      growComposer();
      build(payload.brief || 'imported run', null, 'imported');
      const adopted = Array.isArray(payload.plan) ? adoptImportedArgs(payload.plan) : 0;
      toast(adopted ? `run imported — ${adopted} value${adopted === 1 ? '' : 's'} to check before it runs` : 'run imported');
    } catch (error) { toast('import failed: ' + error.message); }
  });
  input.click();
}

/* =========================================================================
   12. ui wiring
   ========================================================================= */

const ui = {
  $prompt: $('prompt'), $build: $('build'), $status: $('status'), $brief: null,
  $useLlm: null, $model: null, $selected: $('selected')
};

/* The model is chosen once, in model.config.json, and read from the bridge;
   '' means "whatever that file names", so the page never picks its own. */
function currentModel() { return ui.$model ? ui.$model.value : ''; }
function modelLabel() { return currentModel() || 'the model'; }
async function loadModelName() {
  if (!ui.$model) return;
  try {
    const response = await bridgeFetch('/api/model');
    const info = await response.json();
    if (!info || !info.ok || !info.model) return;
    ui.$model.replaceChildren(el('option', { value: info.model, text: info.model }));
    ui.$model.value = info.model;
    if (!info.keySet) logEvent('hand', `no API key: ${info.apiKeyEnv} is not set. Add "export ${info.apiKeyEnv}=<key>" to ~/.zshrc and run "launchctl setenv ${info.apiKeyEnv} <key>", then relaunch. Until then only steps that need no model run.`);
  } catch (error) { /* bridge offline: the select keeps its placeholder */ }
}

function submitComposer() {
  const text = ui.$prompt.value.trim();
  if (!text) { setStatus('enter a job before building'); ui.$prompt.focus(); return; }
  runBuild(text);
}

/* The brief is a small outline -- indentation is how a step is nested -- so the
   composer is a textarea that grows with what you write instead of a one-line
   field that silently cannot hold the tree. */
function growComposer() {
  const field = ui.$prompt;
  if (!field || field.tagName !== 'TEXTAREA') return;
  field.style.height = 'auto';
  if (field.scrollHeight) field.style.height = Math.min(field.scrollHeight, 168) + 'px';
}

function setSpeedIndex(index) {
  state.speedIndex = clamp(index, 0, SPEEDS.length - 1);
  state.speed = SPEEDS[state.speedIndex];
  if (ui.$speed) ui.$speed.value = String(state.speedIndex);
  saveUi();
}

function togglePause() {
  state.paused = !state.paused;
  if (ui.$pause) ui.$pause.textContent = state.paused ? 'resume' : 'pause';
}

function toggleRail() {
  uiState.rail = !uiState.rail;
  $('app').classList.toggle('rail-hidden', !uiState.rail);
  saveUi();
  setTimeout(resize, 0);
}

function togglePanel() {
  uiState.panel = !uiState.panel;
  $('app').classList.toggle('panel-hidden', !uiState.panel);
  saveUi();
  setTimeout(resize, 0);
}

async function rescanHands() {
  const ok = await tools.rescan();
  toast(ok ? `${tools.list.length} hands ready` : 'bridge offline — run python3 hands.py');
  fillFixSuites();
  dirty.tools = true;
}

function recordBuild(text, count, source) {
  state.history.unshift({ text, count, source, at: Date.now() });
  if (state.history.length > 20) state.history.length = 20;
  dirty.recent = true;
}

/* =========================================================================
   12b. the repair loop — the one part of this app that does real work
   The loop is loop.js and knows nothing about the page: it is handed `callModel`
   and `callTool` and asked for decisions. This is the seam, and it is deliberately
   thin — the model is model.js, the hands are bridge.js, and neither is
   re-implemented here. What the loop owns is the turn list, the scratch copy and
   the stopping rules; what this owns is the form, the buttons and the readout.
   ========================================================================= */

const fix = {
  running: false, loop: null, status: 'nothing has run yet',
  turns: [], delta: '', outcome: '', workDir: ''
};

/* The suite is a hand, not a command line. That is the bridge's rule (argv comes
   from a manifest, never from a request) and it is also what keeps the field from
   being a shell: a stack this app does not know is one small JSON file away. */
function fillFixSuites() {
  const select = $('fix-suite');
  if (!select) return;
  const suites = tools.list.filter(tool => /-suite$/.test(tool.id));
  const signature = suites.map(tool => tool.id).join(',');
  if (select.dataset.suites === signature) return;
  select.dataset.suites = signature;
  const keep = select.value;
  clear(select);
  if (!suites.length) {
    select.append(el('option', { value: '', text: 'no suite hand installed' }));
    return;
  }
  for (const tool of suites) select.append(el('option', { value: tool.id, text: tool.id }));
  // A browser would select the first option on its own; saying so is both explicit
  // and the only thing the headless harness can see.
  select.value = suites.some(tool => tool.id === keep) ? keep : suites[0].id;
}

async function planShred() {
  const task = ($('shred-task').value || '').trim() || 'make the tests pass';
  shred.status = 'planning…';
  dirty.shred = true;
  try {
    const planned = await Planner.planTask(currentModel(), task, { maxDepth: 3, maxWidth: 5, maxLeaves: 12 }, {
      askModel: (model, system, user, schema) => askModel(model, system, user, schema),
      parseBrief: tornado.parseBrief
    });
    shred.tree = planned.tree;
    $('shred-tree').value = outlineFromTree(planned.tree);
    shred.status = 'planned ' + planned.meta.leaves + ' leaves' + (planned.meta.fallback ? ' (fallback)' : '') + ' · ' + planned.meta.repairs.length + ' repairs';
  } catch (error) {
    shred.status = 'planning failed: ' + error.message;
  }
  dirty.shred = true;
}

function demoAdapters() {
  let calls = 0;
  return {
    callModel: async () => ({ content: '', toolCalls: [{ name: 'finish', args: { summary: 'demo leaf done' } }] }),
    callTool: async (id) => {
      if (id === 'make-work-dir') return { ok: true, result: { plan: { argv: ['/bin/mkdir', '-p', '/tmp/shred-demo/tree'] } } };
      if (id === 'run-suite') { calls += 1; return { ok: true, result: { exit: calls > 1 ? 0 : 1, output: 'demo suite' } }; }
      return { ok: true, result: { exit: 0, output: 'demo' } };
    }
  };
}

async function runShred() {
  if (shred.running) { toast('a shred run is already going'); return; }
  const mode = $('shred-mode').value || 'demo';
  /* The tree textarea is editable: what is there is what runs. */
  const outline = ($('shred-tree').value || '').trim();
  let tree = shred.tree;
  if (outline) {
    try {
      const parsed = tornado.parseBrief(outline);
      const convert = (nodes) => nodes.map(n => ({
        clause: n.clause, children: convert(n.children || []),
        hands: Planner.defaultHandsFor(n.clause, Planner.KNOWN_HANDS),
        check: Planner.defaultCheckFor(n.clause)
      }));
      tree = convert(parsed);
    } catch (error) { shred.status = 'tree parse failed: ' + error.message; dirty.shred = true; return; }
  }
  if (!tree || !tree.length) { shred.status = 'plan first, or type a tree outline'; dirty.shred = true; return; }
  if (mode === 'live' && !bridge.online) { shred.status = 'the bridge is offline, so live leaves have no hands'; dirty.shred = true; return; }
  shred.running = true;
  shred.leaves = [];
  shred.status = 'running (' + mode + ')…';
  dirty.shred = true;
  const abort = new AbortController();
  shred.abort = abort;
  const demo = demoAdapters();
  try {
    const { record } = await Shred.runTree(tree, {}, {
      task: ($('shred-task').value || '').trim(), model: currentModel(),
      runId: new Date().toISOString().replace(/[:.]/g, '-'),
      repo: '', workRoot: '$HOME/Documents/agent-tornado/work', consent: true,
      workDir: mode === 'demo' ? '/tmp/shred-demo/tree' : undefined,
      signal: abort.signal,
      callModel: mode === 'demo' ? demo.callModel : ({ messages, tools: toolSpecs }) => chatWithTools(currentModel(), messages, toolSpecs, undefined, abort.signal),
      callTool: mode === 'demo' ? demo.callTool : (id, args, options) => tools.invoke(id, args, Object.assign({}, options, { signal: abort.signal })),
      judge: async ({ rubric, summary }) => {
        const parsed = await askModel(currentModel(), 'You judge one finished step. Reply with JSON only.', JSON.stringify({ rubric, summary: String(summary || '').slice(0, 500) }), { type: 'object', properties: { pass: { type: 'boolean' }, reason: { type: 'string' } }, required: ['pass', 'reason'] });
        return { pass: !!(parsed && parsed.pass), reason: String((parsed && parsed.reason) || '') };
      },
      onEvent: (kind, payload) => {
        if (kind === 'leaf-start' && !payload.parent) { shred.status = 'leaf ' + payload.id + ': ' + payload.clause; }
        if (kind === 'leaf-pass' || kind === 'leaf-fail') {
          shred.leaves.push({ id: payload.id, clause: payload.clause, status: payload.status, summary: payload.summary });
          logEvent(payload.status === 'pass' ? 'run' : 'error', 'shred · ' + payload.id + ' ' + payload.status);
        }
        dirty.shred = true;
      }
    });
    shred.status = record.done ? 'all leaves passed' : 'not done' + (record.stopReason ? ' — ' + record.stopReason : '');
    shred.leaves = record.leaves.map(leaf => ({ id: leaf.id, clause: leaf.clause, status: leaf.status, summary: leaf.summary, skipped: leaf.skipped, commitSha: leaf.commitSha, rolledBackTo: leaf.rolledBackTo }));
  } catch (error) {
    shred.status = 'shred failed: ' + error.message;
  } finally {
    shred.running = false;
    dirty.shred = true;
  }
}

async function runFix() {
  if (fix.running) { toast('the loop is already running'); return; }
  const repo = ($('fix-repo').value || '').trim();
  const suite = $('fix-suite').value || '';
  const goal = ($('fix-goal').value || '').trim() || 'make the tests pass';
  if (repo.charAt(0) !== '/') {
    setStatus('the repo needs an absolute path — /Users/you/code/thing');
    $('fix-repo').focus();
    return;
  }
  if (!suite) { setStatus('no suite hand is installed — add one manifest to tools/'); return; }
  if (!bridge.online) { setStatus('the bridge is offline, so the loop has no hands'); return; }
  const leave = await askFixLeave(repo);
  if (leave === 'cancel') { setStatus('fix cancelled'); return; }

  fix.running = true;
  fix.turns = []; fix.delta = ''; fix.outcome = ''; fix.workDir = '';
  fix.status = 'copying ' + repo + ' into a scratch folder…';
  dirty.fix = true;
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  // Stop aborts what is in flight -- the model's answer, a suite run -- rather
  // than waiting for it. The closing delta and diff are not given the signal:
  // they are how you see what a stopped run left behind.
  const abort = new AbortController();
  fix.abort = abort;
  const AFTER_STOP = new Set(['repo-delta', 'repo-diff']);
  const loop = Loop.createLoop({
    goal, repo, suite, runId, consent: leave === 'write',
    callModel: ({ messages, tools: toolSpecs }) => chatWithTools(currentModel(), messages, toolSpecs, undefined, abort.signal),
    callTool: (id, args, options) => tools.invoke(id, args,
      AFTER_STOP.has(id) ? options : Object.assign({}, options, { signal: abort.signal })),
    onEvent: (kind, payload) => {
      if (kind === 'prepare') fix.status = 'making a scratch copy…';
      else if (kind === 'prepared') fix.status = 'copy at ' + payload.work + ' — asking ' + currentModel() + '…';
      else if (kind === 'turn') {
        fix.turns = loop.turns;
        fix.status = payload.tool + (payload.ok ? ' ok' : ' failed');
        logEvent(payload.ok ? 'hand' : 'error',
          `fix · ${payload.tool}${payload.ok ? '' : ' — ' + String(payload.output || '').slice(0, 120)}`);
      } else if (kind === 'finish') {
        fix.status = payload.outcome + ' — ' + payload.reason;
      }
      dirty.fix = true;
    }
  });
  fix.loop = loop;
  try {
    const result = await loop.run();
    fix.turns = result.turns;
    fix.workDir = result.workDir;
    fix.outcome = result.outcome;
    fix.status = result.outcome + ' — ' + result.reason;
    const delta = result.turns.filter(turn => turn.tool === 'repo_delta').pop();
    fix.delta = delta ? delta.output : 'no changes';
    setStatus(`fix ${result.outcome} — ${result.reason}`);
    logEvent(result.outcome === 'green' ? 'run' : 'error',
      `fix ${result.outcome} after ${result.turns.length} turns — ${result.reason}`);
  } catch (error) {
    // the loop reports its own refusals as turns; this is only for something
    // genuinely unexpected, and it must not leave the button stuck on 'run'
    fix.outcome = 'blocked';
    fix.status = 'the loop failed: ' + error.message;
    logEvent('error', 'fix loop failed: ' + error.message);
  } finally {
    fix.running = false;
    dirty.fix = true;
  }
}

/* The loop runs unattended, so its one yes is asked for here, before anything
   happens, and in plain words: writing and then testing means running code the
   model wrote, as you. Reading and testing alone is offered as the smaller yes. */
function askFixLeave(repo) {
  return new Promise(resolve => {
    $('modal-title').textContent = 'Start the repair loop';
    clear($('modal-body'));
    $('modal-body').append(
      el('p', { text: `It copies ${repo} into a scratch folder and works only on the copy. Your repo is never written.` }),
      el('p', { text: `With leave to write, ${currentModel()} may rewrite up to ${Loop.MAX_WRITES} files in the copy and run the suite there — which runs code the model wrote, as you, without asking again. It may also read up to ${Loop.MAX_READS} web pages.` })
    );
    const actions = $('modal-actions');
    clear(actions);
    const done = value => { $('modal').classList.remove('open'); resolve(value); };
    actions.append(
      el('button', { class: 'danger', text: 'let it write and test', type: 'button', onclick: () => done('write') }),
      el('button', { text: 'read and test only', type: 'button', onclick: () => done('read') }),
      el('button', { text: 'cancel', type: 'button', onclick: () => done('cancel') })
    );
    $('modal').classList.add('open');
  });
}

function stopFix() {
  if (!fix.loop || !fix.running) { toast('nothing is running'); return; }
  fix.loop.stop();
  if (fix.abort) fix.abort.abort();
  setStatus('stopping the loop…');
}

/* The patch is large and it is for you, so it is read on request rather than paid
   for on every run. Nothing here applies it. */
async function showFixDiff() {
  if (!fix.loop) { toast('run the loop first'); return; }
  setStatus('reading the patch…', true);
  const answer = await fix.loop.diff();
  fix.delta = answer.output || '(no difference)';
  dirty.fix = true;
  setStatus(answer.ok ? 'patch read — nothing was applied' : 'the patch could not be read');
}

/* ---- canvas ---- */

function resize() {
  // A window narrowed since the panel was sized must re-clamp the panel, or the
  // canvas is what pays for it.
  if (uiState.panel) setPanelWidth(uiState.panelW);
  const canvas = $('stage');
  const rect = canvas.parentElement.getBoundingClientRect();
  state.width = Math.max(200, Math.round(rect.width));
  state.height = Math.max(200, Math.round(rect.height));
  state.dpr = Math.min(devicePixelRatio || 1, 2);
  canvas.width = Math.round(state.width * state.dpr);
  canvas.height = Math.round(state.height * state.dpr);
  canvas.style.width = state.width + 'px';
  canvas.style.height = state.height + 'px';
  ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
  grain.width = Math.ceil(state.width / state.grainScale);
  grain.height = Math.ceil(state.height / state.grainScale);
  state.field = new Uint8ClampedArray(grain.width * grain.height);
  clampView();
}
addEventListener('resize', resize);

function pointerMove(event) {
  const rect = $('stage').getBoundingClientRect();
  const x = event.clientX - rect.left, y = event.clientY - rect.top;
  const now = performance.now(), elapsed = Math.max(16, now - state.pointerAt);
  if (state.pointerAt) {
    state.windX = clamp((x - state.pointerX) / elapsed * 8, -1, 1);
    state.windY = clamp((y - state.pointerY) / elapsed * 8, -1, 1);
  }
  state.pointerX = x; state.pointerY = y; state.pointerAt = now;
}

function pick(x, y) {
  let best = null, bestDistance = Infinity;
  for (const agent of tornado.agents) {
    const distance = Math.hypot(agent.x - x, agent.y - y);
    if (distance < bestDistance) { bestDistance = distance; best = agent; }
  }
  return bestDistance <= 26 ? best : null;
}

/* =========================================================================
   13. keyboard
   ========================================================================= */

function typingInAField(target) {
  if (!target) return false;
  const tag = (target.tagName || '').toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable;
}

function onKeyDown(event) {
  const meta = event.metaKey || event.ctrlKey;
  const paletteOpen = $('palette').classList.contains('open');

  if (meta && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    paletteOpen ? closePalette() : openPalette();
    return;
  }
  if (paletteOpen) {
    if (event.key === 'Escape') { event.preventDefault(); closePalette(); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); movePalette(1); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); movePalette(-1); }
    else if (event.key === 'Enter') {
      event.preventDefault();
      const item = paletteItems[paletteIndex];
      if (item) { closePalette(); item.run(); }
    }
    return;
  }
  if ($('keys').classList.contains('open') && event.key === 'Escape') { toggleKeys(); return; }

  if (meta && event.key.toLowerCase() === 'b') { event.preventDefault(); return toggleRail(); }
  if (meta && event.key.toLowerCase() === 'j') { event.preventDefault(); return togglePanel(); }
  if (meta && ['1', '2', '3', '4', '5'].includes(event.key)) {
    event.preventDefault();
    return setTab(TAB_NAMES[Number(event.key) - 1]);
  }

  if (typingInAField(event.target)) {
    if (event.key === 'Escape') event.target.blur();
    return;
  }

  switch (event.key) {
    case '?': event.preventDefault(); return toggleKeys();
    case '/': event.preventDefault(); ui.$prompt.focus(); return;
    case 'Escape': return select(null);
    case ' ': event.preventDefault(); return togglePause();
    case 'ArrowLeft': event.preventDefault(); return setSpeedIndex(state.speedIndex - 1);
    case 'ArrowRight': event.preventDefault(); return setSpeedIndex(state.speedIndex + 1);
    case '[': return setTab(TAB_NAMES[(Math.max(0, TAB_NAMES.indexOf(uiState.tab)) + TAB_NAMES.length - 1) % TAB_NAMES.length]);
    case ']': return setTab(TAB_NAMES[(TAB_NAMES.indexOf(uiState.tab) + 1) % TAB_NAMES.length]);
    case '0': state.view = { x: 0, y: 0, z: 1 }; uiState.follow = false; return;
    case 'f': return followSelection();
    case 'r': return rescanHands();
    case 'j': case 'k': {
      if (uiState.tab !== 'crew') setTab('crew');
      const list = uiState.filtered.length ? uiState.filtered : tornado.agents;
      if (!list.length) return;
      const at = Math.max(0, list.indexOf(state.selected));
      const next = clamp(at + (event.key === 'j' ? 1 : -1), 0, list.length - 1);
      select(list[next]);
      return;
    }
    default: break;
  }
}

/* =========================================================================
   14. wiring
   ========================================================================= */

function wireControls() {
  $('form').addEventListener('submit', event => { event.preventDefault(); submitComposer(); });
  // In a textarea Enter inserts a newline by default, so the build key has to be
  // taken back explicitly. Shift+Enter is left alone: it is how you nest a step.
  ui.$prompt.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submitComposer(); }
  });
  ui.$prompt.addEventListener('input', growComposer);
  growComposer();
  $('pause').addEventListener('click', togglePause);
  $('reset').addEventListener('click', reset);
  $('toggle-rail').addEventListener('click', toggleRail);
  $('toggle-panel').addEventListener('click', togglePanel);
  ui.$useLlm = $('use-llm');
  ui.$model = $('model');
  ui.$speed = $('speed');
  ui.$pause = $('pause');

  // Options come from SPEEDS so the control can never drift from the sim.
  SPEEDS.forEach((speed, index) => {
    ui.$speed.append(el('option', { value: String(index), text: SPEED_LABEL[index] }));
  });
  ui.$speed.value = String(state.speedIndex);
  ui.$speed.addEventListener('change', event => setSpeedIndex(Number(event.target.value)));
  ui.$useLlm.addEventListener('change', saveUi);
  ui.$model.addEventListener('change', saveUi);

  const crewList = $('crew-list');
  crewList.addEventListener('mouseenter', () => { crewHover = true; });
  crewList.addEventListener('mouseleave', () => { crewHover = false; dirty.crew = true; });
  crewList.addEventListener('focusin', () => { crewHover = true; });
  crewList.addEventListener('focusout', () => { crewHover = false; dirty.crew = true; });

  for (const button of document.querySelectorAll('#tabs button')) {
    button.addEventListener('click', () => setTab(button.dataset.pane));
  }

  $('plan-run').addEventListener('click', () => runPlan(false));
  $('plan-dry').addEventListener('click', () => runPlan(true));
  $('plan-propose').addEventListener('click', () => proposePlan(currentModel()));
  $('shred-plan').addEventListener('click', () => planShred());
  $('shred-run').addEventListener('click', () => runShred());
  $('shred-stop').addEventListener('click', () => { if (shred.abort) shred.abort.abort(); });
  $('fix-run').addEventListener('click', () => runFix());
  $('fix-stop').addEventListener('click', stopFix);
  $('fix-diff').addEventListener('click', () => showFixDiff());
  $('crew-filter').addEventListener('input', () => { dirty.crew = true; });
  $('crew-sort').addEventListener('change', () => { dirty.crew = true; });
  $('pick-manifest').addEventListener('click', () => $('manifest-file').click());
  $('manifest-file').addEventListener('change', event => installFiles(event.target.files));

  // drop zone
  const zone = $('dropzone');
  for (const type of ['dragenter', 'dragover']) {
    zone.addEventListener(type, event => { event.preventDefault(); zone.classList.add('over'); });
  }
  for (const type of ['dragleave', 'drop']) {
    zone.addEventListener(type, event => { event.preventDefault(); zone.classList.remove('over'); });
  }
  zone.addEventListener('drop', event => installFiles(event.dataTransfer && event.dataTransfer.files));
  document.addEventListener('dragover', event => event.preventDefault());
  document.addEventListener('drop', event => {
    event.preventDefault();
    if (event.target !== zone && !zone.contains(event.target)) {
      const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
      if (file && file.name.endsWith('.json')) { setTab('hands'); installFiles(event.dataTransfer.files); }
    }
  });

  // camera: wheel zoom, drag pan
  const canvas = $('stage');
  canvas.addEventListener('wheel', event => {
    event.preventDefault();
    const rect = canvas.getBoundingClientRect();
    zoomAt(event.clientX - rect.left, event.clientY - rect.top, event.deltaY < 0 ? 1.12 : 1 / 1.12);
  }, { passive: false });
  let dragging = null;
  canvas.addEventListener('pointerdown', event => {
    dragging = { x: event.clientX, y: event.clientY, vx: state.view.x, vy: state.view.y };
    uiState.follow = false;
    canvas.classList.add('grabbing');
  });
  canvas.addEventListener('pointermove', event => {
    if (dragging) {
      state.view.x = dragging.vx + (event.clientX - dragging.x);
      state.view.y = dragging.vy + (event.clientY - dragging.y);
      clampView();
      return;
    }
    pointerMove(event);
  });
  for (const type of ['pointerup', 'pointerleave', 'pointercancel']) {
    canvas.addEventListener(type, () => { dragging = null; canvas.classList.remove('grabbing'); });
  }
  canvas.addEventListener('click', event => {
    const rect = canvas.getBoundingClientRect();
    select(pick(event.clientX - rect.left, event.clientY - rect.top));
  });

  // panel resize
  const split = $('split') || document.createElement('div');
  let resizing = false;
  split.addEventListener('pointerdown', event => { resizing = true; event.preventDefault(); });
  addEventListener('pointermove', event => {
    if (!resizing) return;
    setPanelWidth(innerWidth - event.clientX);
  });
  addEventListener('pointerup', () => { if (resizing) { resizing = false; saveUi(); resize(); } });

  // palette
  $('palette-input').addEventListener('input', event => renderPalette(event.target.value));
  $('palette').addEventListener('click', event => { if (event.target.id === 'palette') closePalette(); });
  $('keys').addEventListener('click', event => { if (event.target.id === 'keys') toggleKeys(); });
  addEventListener('keydown', onKeyDown);
}

async function installFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  let installed = 0;
  for (const file of files) {
    if (!file.name.endsWith('.json')) continue;
    try {
      const text = await file.text();
      // a manifest names programs to run, so you read what it runs first
      if (!(await confirmInstall(file.name, text))) { logEvent('hand', `${file.name} not installed`); continue; }
      const body = await tools.install(file.name, text, false, true).catch(async error => {
        if (!/already exists/.test(error.message)) throw error;
        const answer = await confirmStepReplace(file.name);
        if (!answer) return null;
        return tools.install(file.name, text, true, true);
      });
      if (body) { installed++; logEvent('hand', `installed ${file.name} → ${body.tools.join(', ')}`); }
    } catch (error) {
      logEvent('error', `${file.name}: ${error.message}`);
      toast(`${file.name} refused: ${error.message}`);
    }
  }
  if (installed) { toast(`installed ${installed} manifest${installed === 1 ? '' : 's'}`); setTab('hands'); }
  else { toast('nothing installed'); }
}

/* What a dropped manifest would let the hands do, in the words it uses: each
   tool, its kind, the program it runs and where it may reach. A file that does
   not parse is passed on as it is -- the bridge refuses it with the reason. */
function describeManifest(text) {
  let raw;
  try { raw = JSON.parse(text); } catch (error) { return ['(not valid JSON — the bridge will say why)']; }
  const entries = raw && Array.isArray(raw.tools) ? raw.tools : [raw];
  return entries.map(entry => {
    if (!entry || typeof entry !== 'object') return '(not a tool)';
    const reach = entry.argv ? 'runs ' + entry.argv.join(' ')
      : entry.url ? 'calls ' + entry.url
      : entry.kind === 'web-read' ? 'reads the web'
      : (entry.roots || []).length ? 'files in ' + entry.roots.join(', ') : '';
    return `${entry.id || '(no id)'} · ${entry.kind || '?'}${reach ? ' · ' + reach : ''}${entry.confirm ? ' · asks first' : ''}`;
  });
}

function confirmInstall(name, text) {
  return new Promise(resolve => {
    $('modal-title').textContent = 'Install manifest';
    clear($('modal-body'));
    $('modal-body').append(el('p', { text: `${name} adds these hands. They run as you, with no further question unless marked "asks first":` }));
    for (const line of describeManifest(text)) $('modal-body').append(el('p', { class: 'mono', text: line }));
    const actions = $('modal-actions');
    clear(actions);
    const done = value => { $('modal').classList.remove('open'); resolve(value); };
    actions.append(
      el('button', { class: 'danger', text: 'install it', type: 'button', onclick: () => done(true) }),
      el('button', { text: 'cancel', type: 'button', onclick: () => done(false) })
    );
    $('modal').classList.add('open');
  });
}

function confirmStepReplace(name) {
  return new Promise(resolve => {
    $('modal-title').textContent = 'Replace manifest';
    clear($('modal-body'));
    $('modal-body').append(el('p', { text: `${name} already exists in the tools folder.` }));
    const actions = $('modal-actions');
    clear(actions);
    const done = value => { $('modal').classList.remove('open'); resolve(value); };
    actions.append(
      el('button', { class: 'danger', text: 'replace it', type: 'button', onclick: () => done(true) }),
      el('button', { text: 'keep the old one', type: 'button', onclick: () => done(false) })
    );
    $('modal').classList.add('open');
  });
}

/* =========================================================================
   15. the loop
   ========================================================================= */

let frames = 0, elapsed = 0;

function tick(now) {
  const dt = Math.min(.05, (now - (tick.last || now)) / 1000);
  tick.last = now;
  if (!state.paused) {
    state.time += dt;
    if (state.speed && tornado.agents.length) stepEpoch(dt * state.speed);
    state.windX *= Math.pow(.04, dt);
    state.windY *= Math.pow(.04, dt);
  }
  followCamera();
  render();
  frames++; elapsed += dt;
  if (elapsed > .5) {
    const fps = Math.round(frames / elapsed);
    $('fps').textContent = fps;
    document.title = tornado.agents.length ? `${tornado.agents.length} agents · agent tornado` : 'agent tornado';
    frames = 0; elapsed = 0;
    updateHud();
  }
  requestAnimationFrame(tick);
}

/* =========================================================================
   16. boot
   ========================================================================= */

function restoreUi() {
  const saved = loadUi();
  if (!saved) return;
  if (saved.rail === false) toggleRail();
  if (saved.panel === false) togglePanel();
  if (saved.panelW) setPanelWidth(saved.panelW);
  if (saved.tab) setTab(saved.tab);
  if (typeof saved.speedIndex === 'number') setSpeedIndex(saved.speedIndex);
  if (ui.$useLlm && saved.useLlm) ui.$useLlm.checked = true;
  if (ui.$model && saved.model) ui.$model.value = saved.model;
  if (saved.brief && ui.$prompt) ui.$prompt.placeholder = saved.brief.slice(0, 70);
}

function boot() {
  wireControls();
  restoreUi();
  resize();
  updateHud();
  dirty.crew = dirty.roots = dirty.plan = dirty.log = dirty.tools = true;
  refreshPanels();
  updateHandsSummary();
  logEvent('boot', 'agent tornado ready — ⌘K for commands, ? for keys');
  if (typeof location !== 'undefined' && location.protocol === 'file:') {
    logEvent('hand', 'opened from disk: hands need the bridge served, so run python3 hands.py');
  }
  bridgeHealth().then(async health => {
    if (health) {
      // The hands must be known before a saved run is rebuilt, or the plan would
      // come back with no hands bound to it.
      await tools.rescan();
      fillFixSuites();
      await loadModelName();
      logEvent('hand', `bridge online · ${health.tools} tools · ${health.toolsDir}`);
      await resumeRun();
      await refreshSavedRuns();
    } else {
      logEvent('hand', 'bridge offline — the tornado runs without it, only the hands need it');
    }
    updateHandsSummary();
    dirty.tools = true;
  });
  setInterval(() => {
    // Refresh the crew on a slow cadence, and never while the pointer is inside
    // the list — pulling rows out from under a click is worse than stale fits.
    if (uiState.tab === 'crew' && !crewHover) dirty.crew = true;
    if (dirty.crew || dirty.log || dirty.tools || dirty.calls || dirty.plan || dirty.roots || dirty.runs || dirty.fix) {
      refreshPanels(true);
    }
  }, 600);
  setInterval(() => { if (!bridge.online) bridgeHealth().then(() => { updateHandsSummary(); dirty.tools = true; }); }, 15000);
  requestAnimationFrame(tick);
  ui.$prompt.focus();
}

boot();
