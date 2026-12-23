---
title: Build brief V4.2
created: 2026-11-28
updated: 2026-11-28
tags: [type/project, status/completed]
aliases: [V4.2 brief]
---

# Build brief V4.2

> [!NOTE] Status: done (2026-11-28)
> Items 1–21 shipped in V4.2 and are verified. 312 tests pass, CI is green on GitHub, and
> `scripts/ui-check.py` passes 17/17 in Chrome with real clicks. Item 22 (ego live) is
> **not done**: no empty Ego Lite profile exists, so ego stays off. In CI, plain Python
> runs on 3.10, because GitHub's runners no longer offer 3.9; 3.9 is tested on the Mac.

**Goal:** finish the build. Close every open item from the 2026-11-09 security and
architecture audit, so V4 is complete rather than "hardened at the P0 level". Ship
it as **V4.2**: tests green, verified live on this Mac, released on GitHub, and
noted in the vault.

**Out of scope:** new features; changing the simulation (`tornado.js`, `stage.js`);
anything in `Projects/V3` or `Projects/SANDBOX TEST CHANGES`.

## Work items

### Security (from the audit, still open)
1. **No more DNS-rebinding gap in the stdlib reader.** `read-web` connects to the
   exact address it checked (pinned connection, TLS still verified against the
   hostname). Scrapin and ego can't be pinned from outside, so before returning
   any text they re-check where the page actually landed. Record that limit in the docs.
2. **Tighten the stdlib redirect handler.** At most 5 hops (`MAX_WEB_HOPS`), the
   same `.local` rule as `web_url`, and the bridge checks every hop.
3. **Fix the `http` kind.** Its body read is capped, and it no longer follows
   redirects off-machine.
4. **Bound the Scrapin body**, and stop text extraction from running on a body
   that's over the limit.
5. **Content-Security-Policy.** Move the inline script into `app.js`. The bridge
   sends a CSP header and the page carries a matching meta tag: scripts from self
   only, connections only to self and Ollama on loopback.
6. **Validate imported run files.** Arguments must fit the hand's schema, unknown
   hands are dropped, and every imported value counts as model-proposed, so it
   asks before it runs.
7. **Retire `--allow-file-origin`.** It let any `Origin: null` page drive the bridge.
8. **Treat `0.0.0.0` as not loopback** when checking Origin and Host.
9. **HTTP server limits:** a per-connection socket timeout (slowloris), a cap on
   concurrent requests, and refusal of chunked bodies or bodies without a length.
10. **Audit log:** cap each line, never log a write's `content`, rotate at a size
    limit, and read only the end of the file when tailing.
11. **Run records:** unique temp files, `fsync`, and an `OSError` comes back as a
    clean 500 instead of a dropped connection.
12. **Uninstall no longer auto-confirms.** It goes through the same confirm dialog
    as everything else.

### Reliability
13. **Every `bridge.js` fetch has a timeout.** `askModel` in `model.js` also
    times out while reading the body, not just until the headers arrive.
14. **Stop works.** The Fix tab's Stop aborts the call in flight to the model and
    the bridge, instead of waiting for it to finish.
15. **No more silent failures.** The `bridge.js` and `index.html` catches that
    swallow errors either log what happened or show it. `rescan` clears stale
    problems too.
16. **Fix bugs found in the audit:** the speed setting is never restored
    (`speed` vs `speedIndex`); `stop()` waits for the bridge to come up instead of
    go down; `--host` is dead code.

### Code health
17. **Tidy `fix.js`.** It becomes importable (`main()` guarded) and its argument
    parsing and bridge adapter get tests. Its record shape matches `tools.invoke`.
18. **Name the magic numbers** touched by this work.

### Testing and CI
19. **CI:** a `package.json` with `npm test`, plus a GitHub Actions workflow that
    runs Node, and Python with and without Scrapin.
20. **New tests for every item above,** plus the gaps the audit listed: 429, 504,
    oversized and chunked bodies, CORS gone, IPv6 and mixed DNS answers, `clip()`,
    and the stdlib redirect handler exercised for real (not mocked away).

### Verification
21. **Live checks on this Mac:**
    - Click through the Fix tab in the real app window. That means the dialog,
      a run, Stop and the diff, with the console checked for CSP errors.
    - Run the repair loop red to green with `qwen2.5:14b`.
    - Read a real page with Scrapin.
    - Confirm the token is refused when missing or wrong.
22. **ego:** if an empty profile exists by then, set `egoProfile` and test it
    live. If not, leave it off and say so plainly. Never use a signed-in profile.

## Done means
- All suites green under Python 3.9 and 3.12, `hands.py --check` clean, and CI green on GitHub.
- The live checks in item 21 pass, and any that can't be run are reported as such.
- READMEs updated, version 4.2, tag `v4.2` and a GitHub release, and `Cyclonic.md` plus
  `Projects/agent-tornado.md` updated.
