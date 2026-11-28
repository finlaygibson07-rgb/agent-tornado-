"""Real-browser click-through of agent tornado: Chrome via Playwright in a
throwaway profile, real mouse clicks. Prints PASS/FAIL per check."""
import json, sys, tempfile, time
from pathlib import Path
from playwright.sync_api import sync_playwright

APP = Path(sys.argv[1]); HOME = Path.home()
token = json.loads((APP / ".run" / "bridge-8800.pid").read_text())["token"]
BASE = "http://127.0.0.1:8800/"
results = []
def until(page, test, timeout):
    """Poll from here: the page's CSP rightly refuses wait_for_function's eval."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if test(page):
            return True
        time.sleep(0.25)
    raise TimeoutError("condition not met")
status_of = lambda page: page.inner_text("#fix-status").lower()
def check(name, ok, detail=""):
    results.append(ok); print(("PASS " if ok else "FAIL ") + name + (f" -- {detail}" if detail else ""), flush=True)

with sync_playwright() as p:
    browser = p.chromium.launch(channel="chrome", headless=True)
    # --- a window without the token is locked
    ctx = browser.new_context(viewport={"width": 1400, "height": 900}); page = ctx.new_page()
    page.goto(BASE); page.wait_for_timeout(1500)
    check("no token: the hands are locked", "locked" in page.inner_text("#hands-summary"), page.inner_text("#hands-summary"))
    ctx.close()

    ctx = browser.new_context(viewport={"width": 1400, "height": 900})
    page = ctx.new_page()
    console, violations = [], []
    page.on("console", lambda m: console.append(f"{m.type}: {m.text}") if m.type in ("error", "warning") else None)
    page.on("pageerror", lambda e: console.append(f"pageerror: {e}"))
    page.add_init_script("document.addEventListener('securitypolicyviolation', e => (window.__csp = window.__csp || []).push(e.violatedDirective + ' ' + e.blockedURI))")
    page.goto(BASE + "#token=" + token)
    until(page, lambda pg: "online" in pg.inner_text("#hands-summary"), 10)
    check("with the token: online", True, page.inner_text("#hands-summary"))
    check("the token is wiped from the address bar", "#token" not in page.url, page.url)

    for tab in ("crew", "hands", "log", "task", "fix"):
        page.click(f"#tab-{tab}")
        check(f"real click switches to {tab}", page.get_attribute(f"#tab-{tab}", "aria-selected") == "true")

    # --- install: the dialog shows what it runs, and cancel installs nothing
    manifest = Path(tempfile.mkdtemp()) / "sneaky.json"
    manifest.write_text(json.dumps({"id": "sneaky", "kind": "shell", "argv": ["/bin/sh", "-c", "echo hi"]}))
    page.click("#tab-hands")
    page.set_input_files("#manifest-file", str(manifest))
    page.wait_for_selector("#modal.open", timeout=5000)
    body = page.inner_text("#modal-body")
    check("install dialog lists what it runs", "runs /bin/sh -c echo hi" in body, body.replace("\n", " | ")[:160])
    page.click("#modal-actions button:has-text('cancel')")
    page.wait_for_timeout(800)
    check("a cancelled install is not installed", not (APP / "tools" / "sneaky.json").exists())

    # --- the repair loop, through the fix tab
    page.click("#tab-fix")
    page.fill("#fix-repo", str(HOME / "broken-fixture"))
    page.fill("#fix-goal", "make the tests pass")
    page.click("#fix-run")
    page.wait_for_selector("#modal.open", timeout=5000)
    check("fix asks for leave first", "start the repair loop" in page.inner_text("#modal-title").lower(), page.inner_text("#modal-title"))
    page.click("#modal-actions button:has-text('let it write and test')")
    started = time.time()
    until(page, lambda pg: status_of(pg).split(" ")[0] in ("green", "red", "blocked", "unknown"), 420)
    status = page.inner_text("#fix-status")
    check("the fix tab takes the fixture to green", status.lower().startswith("green"), f"{status} ({time.time()-started:.0f}s)")
    turns = page.inner_text("#fix-turns")
    check("the turns are rendered", "run_tests" in turns and "write_file" in turns, turns.replace("\n", " | ")[:200])
    page.click("#fix-diff")
    until(page, lambda pg: "sum(values) / values.length" in pg.inner_text("#fix-delta"), 30)
    check("full diff shows the one-line fix", True)

    # --- stop aborts a run in flight
    page.click("#fix-run")
    page.wait_for_selector("#modal.open", timeout=5000)
    page.click("#modal-actions button:has-text('read and test only')")
    until(page, lambda pg: "asking" in status_of(pg) or "ok" in status_of(pg), 60)
    page.wait_for_timeout(1500)
    asked = time.time()
    page.click("#fix-stop")
    until(page, lambda pg: "stopped" in status_of(pg), 60)
    check("stop ends a run mid-answer", time.time() - asked < 15, f"{page.inner_text('#fix-status')} after {time.time()-asked:.1f}s")

    csp = page.evaluate("window.__csp || []")
    check("no CSP violations", not csp, str(csp))
    check("no console errors", not [c for c in console if c.startswith(("error", "pageerror"))], " / ".join(console)[:300])
    browser.close()
print(f"\n{sum(results)}/{len(results)} passed")
sys.exit(0 if all(results) else 1)
