# Human-pace tests

These tests drive the **real** `extension/background/background.js` (and the real side panel) with a
fake clock, a fake `chrome.*` and, for whole runs, a fake Flow. Nothing here talks to Google.

Run everything (Git Bash, needs Google Chrome and Python 3):

```bash
bash tests/pace/run.sh            # add --edge to also load the extension into a real Edge
```

| File | What it checks |
|------|----------------|
| `core_test.html` | the pure helpers: rolling budgets, spacing, random picks |
| `engine_test.html` + `engine_rules_tests.js` + `engine_review_tests.js` | every gate and rule one at a time (unit level, `sw_harness.js`) |
| `sim_test.html` | whole runs on a virtual clock: send loop + download pipeline + a fake Flow (`sim_harness.js`) — healthy runs, Flow silently dropping 2K files, "unusual activity" cards, a hidden tab, downloads that fail, a Flow that takes no prompts, old content in the project, Pause/Resume at awkward moments, the real finish phase |
| `rates_test.html` | runs per pace, quality, images per prompt and after a warning; what the panel shows (`FOX_PACE.imagesPerHour`) must not promise more than the engine delivers |
| `collector_test.html` | which cards in the page count as a slow-down signal |
| `aspect_test.html` | the per-prompt size switch (`[9:16]` tags) on a mock of Flow's settings panel |
| `build_panel_test.py` | builds a throw-away copy of the panel with a scripted test page (`.panel-test/`) |
| `load_test.py` | loads the extension into a real Edge and checks the service worker starts |
| `mutate.py` + `mutants.py` | breaks one rule at a time in a copy of the engine and checks that the tests notice (about 15 minutes) |

`sw_harness.js` moves its clock inside `sleep()`; that is right for one loop at a time. `sim_harness.js`
keeps a timer queue, so two loops that sleep at the same time interleave as they would in real life.
