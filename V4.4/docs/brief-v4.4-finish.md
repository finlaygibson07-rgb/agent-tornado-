# Brief V4.4-finish: one tornado, on the cloud model, in git

Paste this whole file into Freebuff with `~/agent-tornado-` as the project.
Work in order. At each checkpoint, stop and show me `npm test` output before
going on. Today is 2026-12-17; this was due yesterday, so no extras.

## 0. Where things are (read this, don't rediscover it)

There are three copies of V4 and none of them is the whole thing:

| Copy | What it has | State |
|---|---|---|
| `~/agent-tornado-` (this repo, GitHub `finlaygibson07-rgb/agent-tornado-`) | V4.2 at `V4/`, last commit `f94e701` | **Uncommitted**: the cloud-model switch in `V4/agent-tornado/` (11 files + new `model.config.json`). 179 Python tests pass. |
| `~/Library/Mobile Documents/com~apple~CloudDocs/VALT/asher star/cyclonic/V4.3/` | The Shredder: `planner.js`, `subagent.js`, `shred.js`, shred tab | Not in git anywhere. |
| `…/cyclonic/V4.4/` | V4.3 + snapshots/rollback, plan repairs logged, judge on prose, crew event stream, shred tab live+demo | Its own local git, commits `1ece480`, `a6dea76`, `c356bdf` (checkpoints 0–3 and 5). Checkpoint 4, the local-model bake-off, was never done and is now dropped. Still talks to **Ollama** (`qwen3:14b`, `127.0.0.1:11434`) in `planner.js` and `shred.js`. 185 Python tests pass. |

**The cloud switch** (what the uncommitted diff does, in V4.2):
- `model.js` no longer calls Ollama. It POSTs to the bridge at `/api/model/chat`;
  `hands.py` adds the key from the environment and forwards to an
  OpenAI-compatible `/chat/completions` endpoint.
- `model.config.json` is the one place the model is chosen: `baseUrl`, `model`,
  `apiKeyEnv`, `timeoutSeconds`. The key is **never** written to a file.
- The CSP `connect-src` is now `'self'` only; the `ollama-status` hand is gone;
  the toolbar says "model" not "ollama".
- Current config (changed Dec 11): local FreeLLMAPI gateway,
  `baseUrl http://127.0.0.1:3001/v1`, `model auto`, `apiKeyEnv FREELLMAPI_KEY`.
  The gateway is running on :3001. The direct alternative is OpenRouter:
  `https://openrouter.ai/api/v1`, `meta/muse-ember-1.1:free`, `OPENROUTER_API_KEY`.
  Keep the gateway as the default.

## 1. Ground rules

- **Keep every V4.2 guarantee**: bridge token, writes only in `work/`, the yes
  before writing, stripped env for test suites (the model key must not reach a
  suite either — test this), `read_url` limits, CSP, request deadlines, Stop.
- **Never touch an audit log** (`tools/.audit.jsonl` or any other), and never
  delete or rewrite one. Don't copy `.run/`, `__pycache__/` or `.audit.jsonl`
  into git.
- **Never read, print, log or write a key.** Only `hands.py` reads it, from the
  env var named in `model.config.json`.
- **Don't push, don't open a PR.** Commit locally; I push.
- **Tests first.** New behaviour gets a scripted-model test in
  `tornado-behavior.test.js` (or `test_hands.py`) before any live call.
  `npm test` stays green at every checkpoint.
- Don't change what you weren't asked to. If something in this brief turns out
  to be wrong, stop and tell me rather than working around it.

## 2. Checkpoints

### 1. Commit the cloud switch on V4.2
- Run `npm test` in `V4/agent-tornado/` (JS and Python). Fix anything red.
- Commit the switch as one commit on `main`:
  `V4.2.1: model via the bridge, chosen in model.config.json`.

### 2. Bring V4.3 and V4.4 into the repo
- Copy `…/cyclonic/V4.3/` to `~/agent-tornado-/V4.3/` and `…/cyclonic/V4.4/`
  to `~/agent-tornado-/V4.4/`, leaving out `.git`, `.run`, `__pycache__`,
  `tools/.audit.jsonl`. V4.4's own git history stays where it is; mention its
  three commit hashes in the commit message.
- `npm test` in each `agent-tornado/` must be green as copied (it was green on
  the Mac). Commit: `V4.3 and V4.4: the Shredder and Steady Storm, from the Mac`.

### 3. Put V4.4 on the cloud model
In `V4.4/agent-tornado/` only. Port the switch from checkpoint 1 so that **every**
model call — planner, subagent loop, parent summaries, judge, page, `fix.js`,
`shred.js` — goes through the bridge's `/api/model/chat` and `model.config.json`:
- `model.js`, `hands.py` (the route, the key from env, body cap, deadline),
  `index.html` CSP, `tools/dev.json`, the toolbar label, `sim-harness.js`, from V4.2.1.
- `planner.js`: drop `DEFAULT_MODEL = 'qwen3:14b'`; empty model means "what
  `model.config.json` names".
- `shred.js`: `--model` defaults to the config's model; `--model-url` stays,
  for tests only (a stub). Remove the Ollama URL default and Ollama wording
  from `--help`.
- **Free-tier limits are real now.** A 429 or a provider 5xx must not kill a
  run: back off and retry the same call at most twice (honour `Retry-After`,
  cap 30s), and every retry counts against the 120-call cap. A 401 stops the
  run at once with "no model key: set <apiKeyEnv>". Test all three with a stub.
- If V4.4's brief or README still says "no uncensored or abliterated models",
  replace it with: "The model is whatever `model.config.json` names. Free
  providers may log prompts: don't run client code through it."
- `grep -rn "11434\|ollama\|qwen" V4.4/agent-tornado --include=*.js --include=*.py --include=*.html --include=*.json`
  returns only history in comments/README, or nothing.
- Commit: `V4.4: cloud model through the bridge, retries on 429`.

### 4. Live run
- If `FREELLMAPI_KEY` is not set in your environment, **stop here** and tell
  me in one line; don't look for a key anywhere else. I'll set it.
- With it set: start the bridge (`python3 hands.py --start --port 8800`), then
  ```
  cp -R V4/fixtures/broken ~/broken-fixture
  node shred.js --task "fix the mean function in sum.js so the test suite passes" --repo ~/broken-fixture --yes
  ```
  Report: the model that actually answered, the tree it planned, each leaf's
  result, model calls used, wall time, any 429s. Then run `node fix.js --repo
  ~/broken-fixture --diff --yes` once and report the same. Say plainly what
  went wrong.
- Then `scripts/ui-check.py` against the running bridge, and report the count.

### 5. README and close
- Update `V4.4/README.md` (and a short note at the top of `V4/README.md`
  pointing to V4.4 as current) in the same honest style: what changed, what was
  verified live and on which model, what was not.
- Final commit. Show me `git log --oneline -6` and `git status` (must be clean
  except ignored files). Do **not** push.

## 3. Not in this build (say no if I ask mid-build)

- No local-model bake-off; no Ollama fallback.
- No search provider, no parallel leaves, no leaf that acts outside `work/`.
- No self-modification: nothing in a run edits the planner, limits or manifests.
