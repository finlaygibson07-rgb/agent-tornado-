# Brief V4.3: the Shredder

Paste this whole file into Freebuff from the repo root. It is the plan for one
build; work through it in order, and stop at each checkpoint to show me the
tests passing before going on.

## 0. Ground rules

- **Copy, don't edit.** Make `V4.3/` as a copy of `V4/` and do all the work there,
  the same way V4 was made as a copy of V3. V4.2 must stay runnable and untouched.
- **Read first.** Before writing code, read `V4/README.md`, `V4/docs/brief-v4.2.md`,
  `agent-tornado/loop.js`, `model.js`, `plan.js`, `tornado.js` (`parseBrief`) and
  `hands.py`. Summarise in five lines how a run flows today, then start.
- **Keep every V4.2 guarantee.** The token on the bridge, writes only in `work/`, the
  yes before writing, the stripped environment for test suites, the `read_url` limits,
  the CSP, the request deadlines, and Stop. Nothing in this brief loosens any of them.
- **Tests come first.** Every new behaviour gets a test in `tornado-behavior.test.js`
  against a *scripted* model (the same stand-in style the loop tests already use)
  before it touches a live model. `npm test` stays green at every checkpoint.
- **Default model: `qwen3:14b`.** Make the model name one setting in one place, so a
  bigger model is a one-line change.

## 1. The goal in one paragraph

Today the brief is split by a text parser, the model may only add a few sub-steps
under leaves, the crew in the funnel is a simulation, and only one real worker exists:
the repair loop. V4.3 makes the shredding real. A **planner** model tears a task into a
tree. Every **leaf** gets its own **subagent**: a fresh run of the repair loop with its
own short transcript, its own work folder and only the hands that leaf needs. Every
leaf has a **check** that decides whether it worked. Results flow **up** the tree, and
each parent writes a short summary from its children's results. The funnel draws
**the real crew**, not the simulated one.

## 2. The planner (`planner.js`, new)

- `planTask(model, task, limits) -> Tree`. A node is
  `{ id, clause, children, hands: [toolId], check: Check }`.
- The model answers in JSON against a schema (use `askModel`'s `format`). Validate
  everything: unknown hands are dropped, empty clauses are dropped, and depth and width
  are clipped to the limits.
- **A typed outline wins.** If the user wrote an indented outline, `parseBrief` builds
  the tree and the planner may only fill in leaves, exactly as `model.js` does today.
  The planner only invents structure for a plain one-line task.
- **Limits (defaults):** depth ≤ 3, children per node ≤ 5, leaves ≤ 12.
- **Fallback:** if the model's answer fails validation twice, use `parseBrief` and say
  so in the run log. A bad plan must never crash a run.
- **Checks:** each leaf gets one of
  - `suite`: a test hand must exit 0 (`run-suite`, `python-suite`)
  - `file`: a named file must exist in the leaf's work folder and be non-empty
  - `judge`: a second model call scores the leaf's output against a one-line rubric
    the planner wrote, and returns pass/fail plus one sentence of reasoning.
    Prefer `suite` or `file` wherever possible; `judge` is the weakest check.

## 3. The subagent (`subagent.js`, new)

- `runLeaf(leaf, context, limits, signal) -> LeafResult` wraps `loop.js`. Do not
  rewrite the loop; give it a narrower world.
- Each leaf gets:
  - its own work folder: `work/<run-id>/<leaf-id>/`
  - only the hands in `leaf.hands`, plus `finish`
  - a transcript that starts with the leaf's clause, its check, and a short summary
    of what its finished siblings produced (≤ 1,500 characters). It never gets the
    whole tree.
  - its own turn cap (default 8) and write cap (default 4)
- `LeafResult` is `{ status: 'pass' | 'fail' | 'stopped', summary, diff?, turns }`.
  The status comes from the **check**, never from the model saying it finished.
- **One retry.** A failed leaf runs once more with the failure in its transcript,
  then stays failed. No loops.

## 4. The orchestrator (`shred.js`, new; plus a terminal entry like `fix.js`)

- `runTree(tree, limits, signal)` walks the tree depth-first and runs leaves **one at
  a time**. A laptop runs one local model; parallel leaves would only queue up.
- After a parent's children finish, the parent gets one model call to write a
  three-sentence summary of them. A parent with any failed child is marked
  `partial`, and the run keeps going.
- **Global tethers, enforced here and tested:**
  - total subagents per run ≤ 16 (leaves plus retries)
  - total model calls per run ≤ 120
  - wall clock per run ≤ 45 minutes
  - one Stop that aborts the current model call and every leaf not yet run (reuse
    V4.2's abort signal)
  - a leaf can never add children to the tree mid-run. Planning happens once, up
    front, and the tree is frozen when the run starts.
- **The run record** (reuse `plan.js`'s run files): the tree, each leaf's status,
  check result, turns and summary. Nothing written by a leaf is copied anywhere
  outside `work/`.
- `node shred.js --task "..." [--yes] [--model qwen3:14b]` works from the terminal
  with no window open, the same way `fix.js` does.

## 5. The funnel shows the real crew

- Add a `crew` event stream from the orchestrator: `leaf-start`, `leaf-turn`,
  `leaf-pass`, `leaf-fail`, `parent-summary`, `run-stop`.
- In the app, a **live** mode drives `stage.js` from those events: one node per real
  leaf, edges from parent to child, and the V4 signal system for state (idle = no
  channel split, running = slow split, fail = fast split, pass = the discharge snap).
  The simulated crew stays available as **demo** mode.
- Add a sixth panel tab, **shred**: task box, the planned tree (editable before
  running), run / stop, and each leaf's status and summary.

## 6. Checkpoints

1. `planner.js` and its tests, scripted model only. Show me a planned tree for
   "make the tests pass in fixtures/broken and write a one-paragraph note on the fix."
2. `subagent.js` and `shred.js` with tests: a leaf that passes, a leaf that fails then
   passes on retry, a leaf that stays failed, every global cap binding, and Stop
   mid-leaf.
3. A live run with `qwen3:14b` on `fixtures/broken`, from the terminal. Report the
   tree it planned, each leaf's result and the total time, and say plainly what went
   wrong.
4. The live funnel mode and the **shred** tab, checked with `scripts/ui-check.py`.
5. Update `V4.3/README.md`: what changed, what is verified and what is not, in the
   same honest style as V4.2's.

## 7. Not in this build (say no if I ask mid-build)

- No web search provider. The web hand still only reads known URLs.
- No leaf that sends, posts, buys, applies or touches anything outside `work/`.
- No self-modification: nothing in a run can edit the planner, the limits or the
  manifests.
- No parallel leaves.
