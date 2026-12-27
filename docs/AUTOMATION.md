# Driving CrossTab programmatically

How to run the app and verify a change in it, for an agent or a developer automating a
browser. `docs/TESTING.md` is the manual checklist; this is the machine-driven counterpart.

Everything here is an **observed finding with a date**, not a guarantee. Browser behaviour,
WebR and DuckDB-WASM all move. If a recipe stops working, trust the observation that it once
did and re-derive, rather than assuming the app broke.

> **Portability.** Sections marked **[portable]** hold for any machine. Sections marked
> **[this desktop]** are facts about the maintainer's Windows machine and are wrong
> elsewhere — paths, installed tools, and the Chrome profile. A cloud or Linux environment
> needs its own equivalents, and some of it (see *Limits*) has no equivalent at all.

---

## 1. Serving the app — [portable]

**Use the committed dev server.** `npm run dev` (or `node scripts/dev-server.mjs [port]`)
serves the repo root on `http://localhost:8080/`. Zero dependencies.

It sends the headers the app actually needs, which a plain static server does not:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
Cross-Origin-Resource-Policy: cross-origin
Cache-Control: no-store
```

Cross-origin isolation gates `SharedArrayBuffer`, which gates the fast WebR and DuckDB
paths. `credentialless` rather than `require-corp` because it is lenient toward the WebR
CDN, which supplies its own CORP/CORS and so loads fine. `no-store` means an edit shows on
reload.

If the dev server ever falls short, fix *it* rather than spinning up a throwaway — a
throwaway's headers drift from production's and the difference is invisible until something
subtle fails.

**On GitHub Pages the headers come from the service worker instead**, because Pages cannot
send them. The first visit loads un-isolated and `sw.js` reloads once after taking control,
guarded by a `sessionStorage` flag. That dance **cannot be exercised on the dev server**,
which sends real headers and so skips it — it is only testable on Pages.

### `?launch=` skips the launcher

`?launch=start-blank`, `?launch=demo-quant`, `?launch=demo-qual`. Without one you land on
the launcher and have to click through it. Also useful: `?screen=small|full` overrides
screen mode without persisting, and `?assets=local` switches to vendored runtimes.

## 2. Reaching into the app — [portable]

`window.crosstab` is the live engine, not a debug mirror:

```
bus  datasets  dataStore  duckdb  webr  results  menus  importers  exporters
projects  assetStore  loader  plugins  pluginCreator  services  workspaceStore
workspaceManager  codecs  analysisLog  pluginActions  undoCoordinator  projectLog
itemStore  memoStore
```

`crosstab.datasets` is the DataStore facade — `getVariableMeta()`, `getColumns(names)`,
`createWithData()`, `remove(id)`, `getHistory()`, `exportState()`, `restoreState()`,
`recodeVariable()`. `crosstab.dumpLog(filter)` dumps every op across all tiers including
tombstones.

**The Output pane is a SHADOW ROOT.** Reach its DOM through
`document.getElementById('results').shadowRoot`, never `document.querySelector('svg')` or
`#results.children`. Both come back empty with a pane full of output, because shadow
content is in neither the light DOM nor `innerHTML`. This cost an hour and produced a
written-up bug report against code that was working: the model held a complete 5 KB chart
while the page "contained no `<svg>`". A workspace tab is the other one — an opaque-origin
iframe, which `javascript_tool` cannot reach into at all; drive it with real clicks.

```js
const sr = document.getElementById('results').shadowRoot;
sr.querySelectorAll('svg').length;                 // charts actually on screen
[...sr.querySelectorAll('text')].map(t => t.textContent);
```

**A sanitiser sits between a plugin's SVG and the pane** (`core/sanitize-html.js`), so
markup that renders perfectly in a standalone page can arrive stripped. Attributes outside
`ALLOWED_ATTRS` are dropped silently and the rest are kept — which can be worse than
dropping all of them, because a half-kept effect inverts: radar tick labels shipped with
`stroke` + `paint-order`, lost only the ordering, and rendered as white outlines painted
over the glyphs. Check a new SVG attribute against that list, or verify in the app.

Two shapes that cost a round trip every time if you guess:

- There is **no `datasets.getRowCount()`** on that facade.
- `results.getModel()` returns a **bare array**, not `{blocks}`. A table's content is nested
  under `b.table` (`.caption` / `.columns` / `.rows`), not on the block. A text block's
  content is `b.html`; `b.text` reads empty.

Make a throwaway dataset with
`datasets.createWithData({ name, variables: [{ name, type, valueLabels, missingValues }], columns: { name: [...] } })`,
and clean up with `datasets.remove(id)` plus `results.clear()`.

New core modules can be smoke-tested in the page with `await import('/core/xyz.js')`.

## 3. Driving Chrome — [this desktop]

Via the Claude-in-Chrome extension: `list_connected_browsers` → `select_browser` →
`navigate` to localhost. Then `javascript_tool` for everything; see the traps below for why
screenshots are not the primary tool.

**`javascript_tool` returns `{}` for a bare async IIFE** — it logs the pending promise.
Prefix the whole expression with `await`:

```js
await (async () => { /* … */ })()
```

Wrap app calls in `try/catch` returning `{ error, stack }` so a rejection surfaces instead
of an empty object. Returning raw source text from an eval can come back
`[BLOCKED: Cookie/query string data]` — compute booleans and counts in the page instead.

## 4. The traps — [portable behaviour, hit via automation]

These are browser behaviours, not CrossTab bugs, and they produce *timeouts* rather than
errors — which reads as "the app hung" when nothing is wrong.

**Render-gated work does not run in a hidden or occluded tab.** `requestAnimationFrame`
never fires; `setTimeout` and microtasks still do. So it is specifically render-dependent
work that stalls. Consequences:

- **A `<dialog>`'s `close` event never fires**, because Chrome dispatches it from the
  rendering steps. `dialogEl.close('ok')` sets `open = false` and `returnValue`, so the DOM
  looks right while the app's promise never resolves and any `await` on it hits the 45-second
  CDP evaluate cap. **Taking a screenshot forces a frame and flushes every queued `close` at
  once** — that is the reliable workaround.
- `appendTable` can run without ever painting.
- Deferred UI work must not assume a rendering tab. Correct code that never runs looks
  exactly like broken code.

**Display sleep causes the same freeze.** When the *screen* powers off while the computer
stays on, Chrome treats the window as occluded: timers throttle to about once a minute and
rendering pauses. This is about window visibility, not CPU sleep, and it made two whole
sessions look flaky before the cause was found. Before a long automated run, either keep the
screen awake or relaunch Chrome with
`--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --disable-features=CalculateNativeWinOcclusion`.

**Extension screenshots can time out** ("renderer may be frozen") on this project's tab even
while the page answers `javascript_tool` instantly — a heavy-paint/CDP quirk. Read state
through `window.crosstab` rather than looking at pictures.

**Never poll inside one long eval.** A 38-second wait loop blows the 45-second cap. Set a
status flag from a `.then()` and read it with separate one-line evals.

**Never trigger `window.print()` under automation.** The modal print preview blocks the
tab's JS thread, so every later eval queues behind it, and Chrome's own UI cannot be
dismissed from the page. Recovery is to `navigate` the tab — handled by the browser process,
not the blocked renderer. Verify the HTML/docx exporters instead; they return bytes.

**Don't trust `resize_window`.** It has reported success while `innerWidth` stayed put and
`outerWidth` read 0. Size a test iframe instead.

**CDP-synthesised Tab and Escape go to the browser chrome, not the page.** Synthetic
`KeyboardEvent`s do faithfully exercise our own handlers — the logic is ours — but not native
button activation, `:focus-visible` matching, or focus movement.

## 5. Running an analysis without dialogs — [portable]

Plugins are not activated by default. Activate, confirm, then supply every input so the
gather step is skipped entirely:

```js
plugins.applyActivatedSet([...plugins.activatedKeys(), './plugins/builtin-x/index.js']);
pluginActions.listRunnable();            // rich objects: pluginId, run, label, inputs
await pluginActions.runAnalysis('builtin-x.fn', { inputs: { /* … */ } });
results.getModel();
```

**Take the input names from `listRunnable()[i].inputs`, never from a guess.** A wrong key
means `gatherInputs` opens a real `<dialog>` and the run hangs forever. Dismiss a stuck one
with:

```js
[...document.querySelectorAll('dialog.ct-dialog')].find((d) => d.open).close('cancel');
```

### Driving the real dialogs instead

Sometimes the dialog *is* what you are testing. `app.ui.selectVariables` / `selectFromList`
render `<dialog>`s that resolve on `close`.

- Use **`dialogEl.close('ok')`**, not a synthetic click on the OK button. A click sets
  `open = false` and `returnValue` without reliably firing `close`, so the promise never
  resolves.
- Select the *open* dialog: `[...document.querySelectorAll('dialog.ct-dialog')].find(d => d.open)`.
  A blind `document.querySelector('dialog.ct-dialog')` can grab a stale closed one, and
  `dialog[open]` can grab the launcher (`dialog.ctl`, hundreds of buttons).
- Two sequential dialogs have a postMessage round trip between them — **poll for the second,
  never assume a fixed wait.**
- Reading an open dialog's DOM and then `dlg.remove()` works without a close event.

## 6. Driving a real import — [portable, except the file dialog]

The only unautomatable part is the OS file picker, and that is not our code. Stub exactly
that and everything else is the real path: menu → format picker → `pickFiles` → codec
service → sandbox → DataStore.

1. **Activate a codec first** — none is active by default:
   `plugins.applyActivatedSet([...plugins.activatedKeys(), './plugins/builtin-csv-codec/index.js'])`.
2. **Patch the dialog:** override `HTMLInputElement.prototype.click` so a `type="file"` input
   receives `this.files` from a `DataTransfer` holding your `new File([...], 'x.csv')`, then
   dispatches `change`. **The patch dies on every reload** — re-apply it, or the native
   dialog opens and the import silently does nothing: zero datasets, no error, no toast.
3. **File menu:** the item is a plain `<button>` whose text matches `/Import data/`. Click
   `File` first, wait ~150 ms, then click it.
4. **The format picker is `dialog.ct-fmt` and its list is search-filtered.** Set its single
   `<input>`'s `value`, dispatch `input`, then click the row.
5. **Answer each dialog with `dlg.close(value)`.** Values seen: sheet picker `ok`, missing
   codes `ok`, the stack/swap prompt `new` / `swap` / `append`. Several can queue — poll.
6. **Read the result** with `datasets.getVariableMeta()` and `getColumns(names)`.

**A real `.xlsx` to feed it:** `test/xlsx-fixture.mjs` builds genuine OOXML but imports
`node:zlib`, so it cannot run in the page. Generate the bytes in Node and paste them in as
base64 — a small workbook is about 1.5 KB, which fits in one eval.

**A codec that loads an asset cannot be tested in Node as written:** `importAsset` does
`import(URL.createObjectURL(blob))` and Node's ESM loader accepts only `file:`, `data:` and
`node:`. Override `URL.createObjectURL` to return `data:text/javascript;base64,…`, capturing
the source on the way past — a Blob only yields it asynchronously and `createObjectURL` is
synchronous. See `test/excel-codec-streaming.test.mjs` and
`test/parquet-codec-routing.test.mjs`.

## 7. Measuring a pane's layout — [portable]

A workspace pane is an **opaque-origin sandboxed iframe**, so `iframe.contentDocument` is
null from the host page; you cannot measure it the way you measure the host.

The technique that works — and beats a screenshot, because it yields numbers at a width you
choose and is reproducible: **rebuild the pane's DOM in a same-origin iframe you create,
styled with the real stylesheets**, then read `getBoundingClientRect()` and
`getComputedStyle()`.

- `const { BASE_CSS } = await import('/core/plugin-stdlib.js')` for the stdlib sheet.
- For a plugin's own sheet, `fetch('/plugins/<id>/index.js')` and slice between
  ``sheet.replaceSync(` `` and the closing backtick.
- Build `srcdoc` with `<html data-screen="small">`, both `<style>`s and the pane's structure;
  size the iframe to the width you want; measure on `onload`.
- **Measure the same DOM against the old CSS too.** A verified before/after beats "it looks
  better".
- Small-screen mode is attribute-driven, so `[data-screen="small"]` rules apply at any
  viewport — you do not need a narrow window.
- **Leaving a host stylesheet out measures a page the device never sees.** Omitting
  `core/launcher.js`'s injected sheet once hid the actual root cause for an hour.

Do not poke `workspaceManager.remountActive()` to recover a pane — it dropped the pane *and*
its tab, and `reconcile()` did not bring it back. Reload the page.

## 8. Headless Chrome from the CLI — [this desktop]

When the extension is not connected at all (the maintainer was on a phone):

```
chrome.exe --headless=new --disable-gpu --virtual-time-budget=30000 --dump-dom URL
```

`--dump-dom` prints the finished DOM, so a page that measures itself into a `<pre>` returns
its numbers to the shell. `--screenshot=out.png` gives an image for a before/after.

- **`--window-size` clamps the width at about 500px.** Put the phone viewport in a
  same-origin iframe you size yourself and read `contentDocument` from the outer page; `vh`,
  `dvh` and `vw` resolve against the iframe.
- Poll the handshake with `requestAnimationFrame`, not `setInterval` — virtual time stalls
  the timer.
- **Retry 2–3 times.** It silently produces nothing perhaps a third of the time.
- Serve from `npm run dev` so ES-module imports resolve.

## 9. Validating statistics against desktop R — [this desktop]

Harnesses live in `spike/`, need a local R, and exit non-zero on failure:
`spike/compare-desktop-r.mjs`, `spike/compare-geo-sf.mjs`, `spike/validate-mixture-R.R`.

`spike/compare-desktop-r.mjs` is the pattern worth copying: it **extracts the generated R from the
plugin at run time** by stubbing `webr.run`, so the comparison cannot drift from what ships.

On this machine: `C:\Program Files\R\R-4.6.0\bin\Rscript.exe`, with a writable user library
at `C:\Users\Ryan\R-libs` (`$env:R_LIBS_USER`). Local R installs official packages as
prebuilt Windows binaries, including ones that do not build in WebR.

Watch for convention mismatches before declaring a difference — argument order, row-versus-
column dependence, and `sf`'s s2 geometry (a geographic CRS makes an edge a great-circle arc;
`sf_use_s2(FALSE)` forces the planar question, and the difference is quadratic in edge
length: 11.4 km at 10°, 1.2 m at 0.1°).

## 10. Judging whether an R package can run in WebR — [portable]

**Read the index first; do not probe.** WebR publishes a CRAN-style index of everything it
has built:

```
https://repo.r-wasm.org/bin/emscripten/contrib/4.6/PACKAGES
```

`core/offline.js`'s `parsePackages()` already parses that format — import it rather than
writing a second parser. Walk `deps` for the dependency closure. Seconds, offline, no
browser, no session to poison. Absence from the index is the one conclusive answer.

**A closure size is not a shared-object count, and the two were conflated here.** Most
packages in a closure are pure R and load no `.so` at all: `AER`'s closure is **63
packages** and loading it took the session from 7 loaded DLLs to **16** — nine objects for
sixty-three packages. Judge a closure by what it *downloads*, not by assuming each entry
costs a slot.

**The "roughly 20 concurrently loaded shared objects" ceiling recorded here did not
reproduce** (measured 2026-12-18, WebR 0.6.0 / R 4.6.0, same pin as when it was written).
A fresh session loading lmtest, MASS, survival, nnet, Matrix, quantreg, sandwich, car,
forecast, vegan, lme4, metafor, igraph, sf, spdep and lavaan reached **60 loaded DLLs with
no failure**, R's own heap at 101 Mb. Count with `length(getLoadedDLLs())`, which is the
actual measure. Treat a load failure as needing diagnosis rather than as a known limit
being hit.

**RETRY A FAILED `library()` BEFORE CONCLUDING ANYTHING.** This is the single most
useful thing in this section, and not knowing it cost us a feature for four months.
Some shared objects fail their **first** `dyn.load` and load on the very next attempt:

```r
library(cubature)   # Error: unable to load shared object '…/cubature.so'
library(cubature)   # ok  — and getLoadedDLLs() proves it really loaded
```

Everything that made the old diagnosis look like a ceiling follows from that:

- **In a dependency chain the first failure aborts the whole package load**, so retrying
  walks the error forward one object at a time — `scan` reports `cubature`, then
  `MCMCglmm`, then loads. That is why the error names an innocent package: it names
  whichever object was *next*, not one that is broken.
- **A failed attempt can poison a package permanently.** `rlang` was reported as "not
  properly installed — the DLL version does not correspond to the package version" and
  stayed broken for the rest of the session, because its `.so` was registered as loaded
  while `R_init_rlang` never ran (`getLoadedDLLs()[["rlang"]]` shows `Dynamic lookup:
  TRUE`). R will not re-`dyn.load` what it believes is loaded. Loaded first in a clean
  session, `rlang` is fine on the first try — it was collateral, and a poisoned package
  needs a new session, not a retry.
- **A failure cascades to the next attempt**, so one genuine first-load failure can make
  a healthy package fail too. Load `scan`'s chain *without* MCMCglmm and 11 packages /
  25 shared objects load with zero failures; add it back and everything downstream dies.

**A retry is a DIAGNOSTIC, not a fix — never ship one.** The first failed `dyn.load`
permanently degrades the whole session, and retrying rescues only its own module. Measured:
in a fresh session, one failed `library(cubature)` is enough that `survival` can no longer
load `splines` and `lmtest` can no longer load `zoo` — both of which load instantly in a
clean session. Retrying cubature makes *cubature* work and changes nothing else; after it,
`nnet` recovered on a second attempt while `survival`, `lmtest`, `quantreg` and `dplyr`
were **permanently** dead, four attempts each, their dependencies half-loading as the
count climbed. A blind `for` loop around `library(scan)` reproduced the worst case: by
attempt 4 nothing loaded at all, not even base `splines`, with the DLL count frozen.

So the retry is how you learn whether a package *can* load. It is not how you make it load
for a user. **Recovery is `webr.restart()`** — that took a comprehensively poisoned session
straight back to loading `survival` and `lmtest` cleanly, which is the strongest argument
for the Restart R control existing. (Restart is not infallible: a restart after a 60-DLL
session once left `grid` and `Matrix` failing. Reload the page if a restart doesn't take.)

**Audit of what we actually ship (2026-12-18).** All 55 R packages named in a plugin
manifest or a `library()` call were installed and loaded in clean sessions. **54 of 55 load
first try** — a single session took 44 of them to **99 loaded DLLs** without one failure.
`scan` is the only one that fails, and only ever on `cubature`. So today's exposure is
zero: nothing in the shipped set needs a retry, and nothing would be helped by one. The
sole failure in that 44-package sweep was `topicmodels` at **100** DLLs, which then loaded
fine at 17 in a fresh session — so if a count-based ceiling exists at all it is somewhere
near 100, not 20. Unconfirmed, and not worth probing until something hits it.

**What it is NOT.** Both obvious explanations were tested and both are wrong: it is not
unresolved imports (`MCMCglmm.so` imports no `invoke_*`/`emscripten_longjmp` and still
needs a retry, while `Rcpp.so` imports both tags and never does), and it is not size
(`sf.so` is 21 MB with 2.8 MB of static data and loads first time; `MCMCglmm.so` is 95 KB
with 1.6 KB and does not). Unexplained, reproducible, and worked around by retrying.

`Restart R` is **not** a clean session for this purpose. After a heavy session a restart
reports `length(getLoadedDLLs())` back at 7 and still fails to load `grid` and `Matrix`.
Count returning to baseline is not health; reload the page.

Then **`HEAD` the `.tgz` for the package itself** — the index lists packages whose binary
was never built. `webr::install()` has returned successfully having installed nothing, so the
first symptom was `library()` failing much later.

When a load does fail:

- **Failures are cumulative, not per-package.** Once a session is loaded up, `dyn.load`
  fails on whichever object is next in line, so the error names an innocent bystander.
  Always test a suspect package standalone before blaming it.
- **Unloading does not reliably give a slot back**, so you cannot clear space to make room.
  `detach("package:x", unload = TRUE)` released **no** DLL in testing; `unloadNamespace()`
  released some (`zoo`, `lattice`) and not others (`lmtest`, which stayed loaded). Three
  packages took a session from 7 DLLs to 17, and unloading all three returned it to 14, not
  7. Repeated load/unload cycles are at least stable rather than creeping (13 → 12, three
  times over). The only reliable reset is a new session.
- **A long-lived tab degrades and produces false failures.** Re-check any feasibility result
  in a fresh session before recording it — a wrong "impossible" closes off features
  permanently.
- **The R library filesystem is read-only**, so you cannot trim a package's imports to get
  under the ceiling.
- A convenience wrapper can be the entire cost: check whether the package you want is a
  wrapper before accepting its closure.

When a package genuinely cannot load, ask what it actually *computes* — several measures
turned out to be rank arithmetic, hand-rolled in JS, and better than the R route.

## 11. Round-trip testing a format — [portable]

`scripts/roundtrip-oracle.mjs` (pure, unit-tested by `test/roundtrip-oracle.test.mjs`)
plus `scripts/roundtrip-drive.mjs` (runs in the page) answer one question: **what did
the store lose between clicking export and finishing import?**

```js
const rt = await import('/scripts/roundtrip-drive.mjs');
const result = await rt.run(window.crosstab, 'qdpx');
console.log(result.report);
```

Kick it off without awaiting in the same eval — a full trip exceeds the 45-second CDP
cap. Stash the promise on `window` and read the result with a second one-liner.

Two rules this harness exists to enforce, both learned by shipping the bugs:

- **Snapshot the STORE, never a parser's return value.** The QDPX coding bug lived
  between the importer returning five segments and `save()` dropping them for want of an
  `id`. Any check that stopped at "the function returned five" passed.
- **A round trip is not a correctness proof.** It passes when both directions are wrong
  in the same way — invent a non-standard element, read your own invention back
  perfectly, ship a file nothing else opens. Pin formats with an external authority
  against it too: the XSD for QDPX, desktop R for `.sav`/`.dta`.

Loss that is real and intended is declared per adapter in `ADAPTERS[name].expected`
(QDPX has nowhere to put a value-label map, so a factor returns as a string). A declared
loss that **stops** happening is reported as `stale-expectation`, so a fix forces the
declaration to be updated rather than leaving a blind spot behind it.

The fixture (`NASTY` in the oracle) is where most of the value sits: every QDPX bug was
"the fixture did not have that case". It carries unicode and punctuation, the
empty-string-vs-null distinction, a factor whose meaning is in its labels, user-missing
codes, a float beside integers, and columns named exactly what the QDPX importer calls
its own. Adding a format means adding an adapter, not a new harness.

### What each format costs

Measured, not assumed — one run per format against the fixture, declared in
`ADAPTERS[name].expected` so a NEW loss stands out against the known ones.

| format | what it loses |
|---|---|
| **SPSS `.sav`** | **nothing** |
| **Parquet** | **nothing** — variable metadata rides in the footer's `key_value_metadata`, which is what that block is for |
| Stata `.dta` | measurement level (no such concept); user-missing codes (Stata uses `.a`–`.z` sentinels, not declared codes) |
| NDJSON | everything about a COLUMN — labels, value labels, user-missing, factor→numeric. A stream of records has no schema to put them in. Values themselves survive, `""` included |
| CSV | the same, and it has nowhere to put metadata at all. `""` also returns as null: in `a,,b` versus `a,"",b` the bytes are identical, so an empty field can only mean absent |
| QDPX | factor→string and value labels (no value-label map in REFI-QDA); user-missing codes |

Two entries moved out of this table rather than staying in it. Parquet's losses were
**ours, not the format's** — it has a metadata block and we were not writing one — and
NDJSON's `""` → null came from a shared ingest rule written for delimited text. A loss
is only acceptable when the format genuinely cannot express the thing.

Excel is READ-ONLY — the codec declares no `write`, so there is no round trip to run.

### The `.crosstab` bundle

Not a dataset format, so it has its own runner and its own comparison
(`rt.runBundle(ct)` / `diffProjects`): every dataset, the codebook, the coded passages,
the output and the transform history. Run against a project with three datasets (two
sharing column names), labels, value labels, user-missing codes, a factor, unicode, an
empty string, a codebook with colours and themes, a coding, and an analysis.

**Everything survives except the Output pane.** Opening a `.crosstab` does not restore
results, while opening the SAME project from browser storage does — verified both ways.
The bundle is not missing the information: its log carries the `runAnalysis` ops, so the
recipe travels and only the replay is absent. Hand someone a bundle and they get the
data, the codebook, the codings and the history, and an empty Output where you had
results. Declared in the adapter, so the day it is fixed the run asks for the
declaration to be removed.

**A trap this one taught, worth repeating:** the first version reported CLEAN, and was
wrong. Opening a project does not empty the Output pane, so the blocks still on screen
afterwards could equally be ones the bundle restored or ones that were never removed —
and the comparison could not tell. Clearing Output before the open is what made the
question answerable. Any snapshot of a surface that PERSISTS across the operation under
test has the same hole in it.

### The GSS stress run

The fixture only contains losses someone thought to write down. Point the same harness
at a real survey:

```js
rt.run(ct, 'spss', { seedWith: rt.seedFromFile('/sample-data/GSS2024.sav', 'SPSS') })
```

3,986 × 980, a 32 MB `.sav` out and back: **clean**. It took two real bugs to get there,
both of which only a file like that would show — `octet_length(VARCHAR)` (see
`test/duckdb-sql-dialect.test.mjs`) and 91 missing codes per variable where SPSS allows
three (`test/readstat-missing-pack.test.mjs`). `sample-data/` is gitignored, so this is
a helper rather than a committed fixture.

**On its first run against QDPX it found four things** that all the format's own tests
had missed — variable labels written but never read back, the import's synthetic `name`
column displacing a real data column of the same name, the documents column losing its
label, and (as a driver bug, worth knowing) codings that only materialise when the
Coding tab is opened, because that is where `pendingImport` resolves.

## Limits — what automation cannot establish

- **Real `Tab` / `Escape` / focus-ring behaviour and native button activation.** CDP keys go
  to the browser chrome. These need a human.
- **Touch.** Whether a 44px target suits a thumb, and whether the on-screen keyboard shifts
  a layout. This project is tested on iPhone and iPad regularly, and "works with a mouse" has
  never been the whole story — several defects were found in seconds on real hardware after
  passing every automated check.
- **The service worker's cross-origin-isolation reload on Pages**, which the dev server's real
  headers skip.
- **Anything needing a device's own browser** — in particular, an environment with no access
  to a running Chrome cannot verify a UI change here at all. The test suite is pure Node and
  cannot see render bugs, dialog behaviour, WebR, or DuckDB.
- **Whether a test double still resembles the thing it stands in for.** The suite cannot
  compare a stub against the real surface, so a double that is MORE capable than production
  turns a green run into evidence of nothing. #211 found a two-year-old one: the unit test for
  the broker's `#columnsAcross` stubbed `getColumns` with a dataset-aware fake, while the real
  `app.data.getColumns` dropped the selector and answered from the active dataset — so every
  cross-dataset column read a plugin made returned `{}`, and the matching metadata read
  returned the WRONG dataset's variables under the right dataset's name. Wiring between two
  real objects is checkable only by running them. When a double is the only thing standing
  between a test and the host, assume the wiring is unproven until the app has run it.

### Two environment traps that invalidated checks — [this desktop]

- **Cache Storage silently fails when Chrome's `--user-data-dir` is under `%TEMP%`.** Every
  `cache.put()` throws `InvalidAccessError: Entry already exists`, even on a provably empty
  cache with a random name, with plenty of quota. Nothing to do with the code under test. Move
  the profile out of the temp tree. The failure mode is *weaker tests that still pass* — a
  service-worker boot test ran green while the offline cache was never exercised at all.
- **`pkill -f dev-server.mjs` does not kill a backgrounded Node server on Windows under Git
  Bash.** It reported success while the server kept serving, which quietly turned a
  "stalled network" negative control into a healthy run. Kill by PID from
  `netstat -ano | grep :8080`, and *prove* the stall with `curl -m 5` (expect exit 28) before
  trusting the result.

## Measuring whether chart text is clipped

The chart tests estimate character widths (0.62em) because Node has no text metrics.
That estimate is good enough to catch gross overflow and it missed a real one: radar
spoke labels clipped from 24pt while every test passed. The browser knows the truth.

`#results` is a **shadow root**, so reach the SVG through it:

```js
const sr = document.querySelector('section#results').shadowRoot;
const svg = sr.querySelector('svg');
const [vx, vy, vw, vh] = svg.getAttribute('viewBox').split(/\s+/).map(Number);
const over = [];
for (const t of svg.querySelectorAll('text')) {
  const b = t.getBBox();                       // real, laid-out geometry
  if (b.x < vx - 1 || b.x + b.width > vx + vw + 1
   || b.y < vy - 1 || b.y + b.height > vy + vh + 1) over.push(t.textContent.trim());
}
```

To drive a chart option, set the input inside the same shadow root and dispatch the
events the widget listens for — this is the control's own path, not a back door:

```js
const lab = [...sr.querySelectorAll('label')].find(l => l.textContent.trim() === 'X tick label size');
const input = lab.querySelector('input') || sr.getElementById(lab.htmlFor);
input.value = '24';
input.dispatchEvent(new Event('input', { bubbles: true }));
input.dispatchEvent(new Event('change', { bubbles: true }));
```

Allow a redraw (~400ms) before measuring. Check **both** axes: an x-only check passes a
two-line label hanging off the bottom of the canvas.

## Comparing WebR against desktop R — check the versions first

Every visible numeric disagreement found between CrossTab and desktop R so far has
been a package **version** difference, not the platform. Measured on R 4.6.0 both
sides: same version and pure R is exact, same version and compiled C agrees to ~1e-8,
and a version difference is worth whatever the authors changed.

**Read WebR's versions as integers.** The browser console redacts a dotted version
string as a suspected token, so `as.character(packageVersion("lme4"))` comes back
blanked and it is easy to assume rather than read:

```js
const code = `
  nums <- function(p) as.integer(unlist(strsplit(gsub('[-.]', ' ', as.character(packageVersion(p))), ' ')))
  list(lme4 = nums('lme4'), rver = c(as.integer(R.version$major),
       as.integer(strsplit(R.version$minor, '[.]')[[1]])))`;
```

**Find the right contrib path.** WebR's R version decides it, and reading the wrong one
is how the wrong answer gets written down:

```sh
curl -s https://repo.r-wasm.org/bin/emscripten/contrib/4.6/PACKAGES \
  | awk -v RS='' '$0 ~ /(^|\n)Package: lme4\n/' | grep -m1 '^Version:'
```

**Install the matching version locally without a toolchain.** Dated Posit snapshots
serve Windows binaries, so a source build — and `make`, which this machine lacks — is
not needed:

```r
install.packages("lme4", lib = "~/Rlme4old", type = "binary",
                 repos = "https://packagemanager.posit.co/cran/2026-10-15")
```

Find a snapshot carrying the version you want by probing a few dates:

```sh
for d in 2026-06-01 2026-09-01 2026-12-01; do
  curl -s "https://packagemanager.posit.co/cran/$d/bin/windows/contrib/4.6/PACKAGES" \
    | awk -v RS='' '$0 ~ /(^|\n)Package: lme4\n/' | grep -m1 '^Version:'
done
```

Then run the same fixture under both libraries with `.libPaths()` and compare to twelve
digits. If they agree, the platform is exonerated and the difference is the version.
