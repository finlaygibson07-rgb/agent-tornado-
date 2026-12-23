# agent tornado V5

The version that works end to end on free cloud AIs.

- **It switches between AIs by itself.** Requests go through
  [OmniRoute](https://github.com/cheaper-inference/OmniRoute), a gateway on your own
  machine. When one AI hits its free limit, the next one answers.
- **It repairs real code.** It copies a project, edits the copy, reruns the tests and
  prints the change. Your original is never written to.
- **Dry run, then Execute, works.** In earlier versions a dry run marked every step as
  done, so Execute then did nothing.
- **No AI keys in the tornado.** They live inside OmniRoute.

## Set it up

You need a Mac, Docker, Node 20+, Python 3.9+ and a Chromium-family browser.

### 1. Start OmniRoute

From this folder. The second line writes fresh random secrets, and does nothing if a
`.env` is already there: replacing it later locks OmniRoute out of its saved keys.

```sh
cd omniroute
[ -e .env ] || (umask 077; printf 'JWT_SECRET=%s\nAPI_KEY_SECRET=%s\nSTORAGE_ENCRYPTION_KEY=%s\nREQUIRE_API_KEY=false\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env)
docker compose up -d
docker logs omniroute 2>&1 | grep 'ONE-TIME bootstrap token'
```

Open <http://127.0.0.1:20128>, enter that token and choose a password.

### 2. Connect free AIs

In OmniRoute's **Providers** page, add a key from any of these. One is enough to start;
two or more is what makes switching possible.

| Provider | Get a key |
|---|---|
| Groq | <https://console.groq.com/keys> |
| Google Gemini | <https://aistudio.google.com/apikey> |
| NVIDIA | <https://build.nvidia.com> |
| Cloudflare Workers AI | <https://dash.cloudflare.com/profile/api-tokens> (also needs your Account ID) |

Then turn on **Hide paid models** in OmniRoute's settings. Free plans have limits and
their terms can change, so don't add a card if you want to be sure of paying nothing.

### 3. Start the tornado

```sh
cd ../agent-tornado
./launch.command
```

Tick **model**, type a job, then **Build → Propose args → Dry run → Execute**. It asks
before running anything that changes files or uses a value the AI chose.

### 4. Prove it on the broken example

With the bridge from step 3 running. The repo must be somewhere under your home folder.

```sh
node fix.js --repo "$(cd ../fixtures/broken && pwd)" --diff
```

It should end with `outcome  green`.

To stop: `./launch.command stop`, and `docker compose stop` in `omniroute/`.

## The tools

The agents can only use what is declared in
[`agent-tornado/tools/`](agent-tornado/tools/). Drop in a `.json` file to add one; the
[tools guide](agent-tornado/tools/README.md) has the format.

| File | Tools | What they do |
|---|---|---|
| `inspect.json` | `list-dir`, `read-file`, `search-text` | Look around, read only |
| `dev.json` | `git-status`, `run-tests` | Check a repo; running tests asks first |
| `web.json` | `read-web` | Read one public web page as text |
| `write.json` | `write-note` | Write a markdown note; asks first |
| `fix.json` | `make-work-dir`, `copy-repo`, `write-file`, `run-suite`, `python-suite`, `repo-delta`, `repo-diff`, `work-list`, `work-read`, `work-search` | The repair loop, working in a scratch copy |

## What was tested (2026-12-23, on one Mac)

| Check | Result |
|---|---|
| Real repair of `fixtures/broken` on the free route | Failing to passing, one file changed, about 7 seconds |
| Two-step job in the browser, dry run then execute | Both steps ran |
| Taking turns across Groq, Gemini, Cloudflare and NVIDIA | 12 of 12 answered with a correct tool call |
| Overload, Groq first in line | Moved to Gemini, then Cloudflare, as limits were hit |
| Automated tests | JavaScript and Python suites pass |

The turn-taking and overload checks used temporary OmniRoute routes. The shipped setting,
`auto/coding:free`, normally stays with one working AI and changes when it has to.

**Know before you rely on it:**

- The repair test is one small, deliberately broken project. Larger repairs are untested.
- Some free replies are slow. The longest seen was 80 seconds; the tornado waits 180.
- NVIDIA never hit its limit in testing, so moving away from it has not been seen.
- Free AI plans may keep or train on what you send. Don't use it on private code unless
  you accept that.
- The Shredder tab (`shred.js`) has automated tests but was not run live for V5.

## Settings and safety

- The model is chosen in one place, `agent-tornado/model.config.json`. An empty
  `apiKeyEnv` is allowed only for a gateway on `127.0.0.1`; any other address must name
  the environment variable holding its key.
- The tornado and OmniRoute listen only on this machine. The tornado's tools also need a
  token that is new on every start.
- Repairs happen in `~/Documents/agent-tornado/work/`. Copying a change back is up to you.

The [full manual](agent-tornado/README.md) covers the design, limits and file layout.
[V4.4's README](../V4.4/README.md) has the earlier security and audit history.
