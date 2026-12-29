# Running CrossTab offline (air-gapped)

CrossTab's security pitch is that **your data never leaves the machine** — every
analysis runs locally in the browser. For some projects that promise is a hard
contractual requirement: data-vendor agreements can stipulate that the data
"cannot be loaded on any computer connected to the internet."

By default CrossTab loads its heavy runtimes (WebR/R-WASM, DuckDB-WASM, Apache
Arrow, the hyparquet writer) and R packages from public CDNs — so the *default*
build needs a network. This guide makes CrossTab run on a machine with **no
internet at all**.

The idea: vendor every asset to same-origin files once (on a connected machine),
then copy the whole app to the air-gapped machine and tell it to load locally.

> This air-gapped build is one of three ways CrossTab works without a connection,
> and there is now a fourth control that does the opposite — **Work offline** refuses
> a network you have.
> See **[The offline model](#the-offline-model)** below for how they fit together.

## The offline model

One model, two cache tiers, applied the same way across every run mode — a browser
tab, an installed desktop PWA, an installed iPad/Home-Screen app, and this
air-gapped build:

- **Tier 1 — the app itself: cached automatically.** The service worker
  ([`sw.js`](../sw.js)) precaches the critical boot files on install, then caches
  every same-origin file as it's served. So after one online load (or a clean
  install) **CrossTab opens and runs its UI with no connection — no opt-in.** An
  *installed* app serves this shell cache-first (instant launch, flaky-network
  proof); a *tab* stays network-first (always fresh) and falls back to cache when
  offline. A navigation to any in-app URL falls back to the cached app document.
- **Tier 2 — the R engine + packages: opt-in.** WebR, DuckDB, Arrow, hyparquet,
  and the R-package closure are large and cross-origin (on the CDN build), so they
  cache only when you turn on **Make available offline** (launcher ▸ Offline). That
  download is what lets you *run analyses* offline.

How the mechanisms map onto this model:

| Mechanism | Tier | When |
| --- | --- | --- |
| Auto shell cache (precache-on-install + cache-on-use) | 1 | always, every mode |
| "Make available offline" toggle (runtimes + R packages) | 2 | opt-in, CDN build |
| Air-gapped vendored build (this guide) | both | the runtimes are vendored *same-origin*, so **Tier 1 caches them automatically too** — and a local server serves everything regardless |
| **Work offline** switch (Settings ▸ Privacy) | neither — it *refuses* the network rather than caching for it | opt-in, any build; see [Work offline](#work-offline--refusing-a-network-you-have) |

So on the air-gapped build you don't need the toggle: the runtimes live under
`./vendor/` (same-origin), the local server always serves them, and the Tier-1
cache picks them up as well. The toggle remains the path for a normal CDN install
that wants to go offline later (e.g. a flight) without re-vendoring.

Updates propagate by shipping a new `sw.js` (it `skipWaiting()`s + claims): tabs
get fresh files immediately online; an installed app refreshes one launch behind.
Status shows in the launcher's **Offline** panel (Tier 1 confirmed always; Tier 2
shows cached size + a Remove control) and a status-bar connectivity indicator.

## 1. Vendor the assets (on a connected machine)

```sh
node scripts/vendor-assets.mjs        # WebR + DuckDB + Arrow + hyparquet + R packages
```

You can also vendor a subset: `node scripts/vendor-assets.mjs webr packages`.
This populates `./vendor/`:

```
vendor/
  webr/dist/            WebR runtime (webr.mjs, worker, R.bin.*, *.wasm)
  webr-packages/        a CRAN-style mirror of the R packages the plugins use
  duckdb/dist/          duckdb-browser.mjs + the mvp/eh worker+wasm pairs
  arrow/arrow.mjs       Apache Arrow, bundled to one self-contained ESM file
  hyparquet-writer/hyparquet-writer.mjs
```

`vendor/readstat/` (the SPSS/Stata/SAS reader) is already committed — it has
always been self-hosted.

**Requirements:** Node 18+ and the system `tar` (built into Windows 10+, macOS,
and Linux). No `npm install` is needed — CrossTab has no npm dependencies.

**R packages:** the mirror covers the dependency closure of the R packages the
**bundled plugins declare** (their `rPackages`) plus the host's own bridges
(`nanoparquet`, `svglite`). If you add plugins or new R packages, **re-run the
script** so their packages are mirrored too. Base R packages (`stats`, `methods`,
…) ship inside WebR and are intentionally skipped.

## 2. Switch to local mode

`core/assets.js` resolves which asset set to use, first match wins:

1. `?assets=local` URL parameter — easiest for a quick test of a vendored build.
2. `globalThis.CROSSTAB_ASSETS_MODE = 'local'` — set it in `index.html` before
   the app's module loads, to make local the permanent default for that copy:

   ```html
   <script>window.CROSSTAB_ASSETS_MODE = 'local';</script>
   ```

3. `globalThis.CROSSTAB_ASSETS = { … }` — an advanced partial override (e.g.
   mirror only WebR locally but keep DuckDB on a CDN). Any subset of
   `webrUrl`, `webrOptions`, `duckdbUrl`, `arrowUrl`, `hyparquetWriterUrl`,
   `duckdbBundles` overrides the chosen mode's defaults.

For a true air-gap deploy, use option 2 so the offline copy never depends on a
query string.

## 3. Copy + serve on the offline machine

Copy the entire app directory (including `vendor/`) to the air-gapped machine and
serve it over HTTP with the cross-origin-isolation headers WebR needs:

```
Cross-Origin-Opener-Policy:   same-origin
Cross-Origin-Embedder-Policy: require-corp
```

On a static host that can't set headers, the bundled `sw.js` service worker
injects them (the existing COI shim). Any local static server works — the key is
that **everything is same-origin**, so no request ever leaves the machine.

### A launcher a teacher can copy and paste

The folder needs *a* server, not a configured one — but "run a web server" is a
sentence that loses most of the people this is for. These are the smallest scripts
that work with **nothing installed beyond what the OS ships**. Save one next to
`index.html` and double-click it.

Deliberately no bundled binary: a folder of text and data is something a security
review can read, hash and approve. An executable we shipped is the one thing that
would make it un-inspectable, which defeats the point of the air-gapped build.

#### Windows — `start-crosstab.ps1`

PowerShell ships with Windows. Right-click the file ▸ *Run with PowerShell*.
**Verified end to end** (2026-12-27): CrossTab boots, is cross-origin isolated, and
runs R. This one sets the isolation headers itself, so even the first load is
isolated.

```powershell
$port = 8777
$root = $PSScriptRoot
$types = @{
  '.html'='text/html'; '.js'='text/javascript'; '.mjs'='text/javascript'
  '.css'='text/css'; '.json'='application/json'; '.wasm'='application/wasm'
  '.png'='image/png'; '.svg'='image/svg+xml'; '.woff2'='font/woff2'
  '.tgz'='application/gzip'; '.data'='application/octet-stream'
}
$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$port/")
try { $listener.Start() } catch {
  Write-Host "Could not open port $port. Is CrossTab already running?" -ForegroundColor Red
  Read-Host "Press Enter to close"; exit 1
}
Write-Host "CrossTab is running at http://localhost:$port/" -ForegroundColor Green
Write-Host "Keep this window open while you use it. Close it to stop." -ForegroundColor Yellow
Start-Process "http://localhost:$port/"
while ($listener.IsListening) {
  try {
    $ctx = $listener.GetContext()
    $rel = [Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath.TrimStart('/'))
    if ($rel -eq '') { $rel = 'index.html' }
    $full = [System.IO.Path]::GetFullPath((Join-Path $root $rel))
    if (-not $full.StartsWith([System.IO.Path]::GetFullPath($root))) {
      $ctx.Response.StatusCode = 403; $ctx.Response.Close(); continue
    }
    if (Test-Path $full -PathType Leaf) {
      $bytes = [System.IO.File]::ReadAllBytes($full)
      $ext = [System.IO.Path]::GetExtension($full).ToLower()
      $ctx.Response.ContentType = if ($types.ContainsKey($ext)) { $types[$ext] } else { 'application/octet-stream' }
      $ctx.Response.Headers.Add('Cross-Origin-Opener-Policy', 'same-origin')
      $ctx.Response.Headers.Add('Cross-Origin-Embedder-Policy', 'require-corp')
      $ctx.Response.Headers.Add('Cross-Origin-Resource-Policy', 'cross-origin')
      $ctx.Response.ContentLength64 = $bytes.Length
      $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
    } else { $ctx.Response.StatusCode = 404 }
    $ctx.Response.Close()
  } catch { }
}
```

#### macOS — `start-crosstab.command`

Save it, then once in Terminal: `chmod +x start-crosstab.command`. After that it is
double-clickable. macOS ships `python3` with Apple's Command Line Tools, which most
Macs already have; if not, the first run shows Apple's own one-click install prompt
and no third-party software is involved.

```sh
#!/bin/sh
cd "$(dirname "$0")" || exit 1
PORT=8777
echo "CrossTab is running at http://localhost:$PORT/"
echo "Keep this window open while you use it. Close it to stop."
( sleep 1; open "http://localhost:$PORT/" ) &
exec python3 -m http.server "$PORT"
```

**No Command Line Tools and no way to install them?** Perl 5.34 is preinstalled on
current macOS, and this is the same thing in Perl — slower, but it needs nothing at
all:

```sh
#!/usr/bin/perl
use strict; use warnings; use IO::Socket::INET; use Cwd 'abs_path'; use File::Basename;
chdir(dirname(abs_path($0))); my $port = 8777;
my %t = ('html','text/html','js','text/javascript','mjs','text/javascript','css','text/css',
         'json','application/json','wasm','application/wasm','png','image/png',
         'svg','image/svg+xml','woff2','font/woff2','tgz','application/gzip');
my $srv = IO::Socket::INET->new(LocalAddr=>'127.0.0.1', LocalPort=>$port, Listen=>20, Reuse=>1)
  or die "port $port busy
";
print "CrossTab is running at http://localhost:$port/
Close this window to stop.
";
system("open http://localhost:$port/ &");
while (my $c = $srv->accept) {
  my $req = <$c> // next; 1 while <$c> =~ /\S/;
  my ($path) = $req =~ m{^GET\s+([^\s?]+)};
  $path = '/index.html' if !$path || $path eq '/';
  $path =~ s{\.\.}{}g; my $f = '.' . $path;
  if (-f $f) {
    my ($ext) = $f =~ /\.([^.]+)$/; my $ct = $t{lc($ext // '')} || 'application/octet-stream';
    open my $fh, '<:raw', $f or next; local $/; my $body = <$fh>; close $fh;
    print $c "HTTP/1.0 200 OK
Content-Type: $ct
Content-Length: " . length($body)
      . "
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp

$body";
  } else { print $c "HTTP/1.0 404 Not Found

"; }
  close $c;
}
```

#### Linux — `start-crosstab.sh`

`python3` is present on essentially every desktop distribution. `chmod +x` once, then
double-click (or run it).

```sh
#!/bin/sh
cd "$(dirname "$0")" || exit 1
PORT=8777
echo "CrossTab is running at http://localhost:$PORT/"
echo "Keep this window open while you use it. Close it to stop."
( sleep 1; xdg-open "http://localhost:$PORT/" >/dev/null 2>&1 ) &
exec python3 -m http.server "$PORT"
```

#### Why the simple ones do not set headers, and why that is fine

`python3 -m http.server` cannot send COOP/COEP. It does not need to: `sw.js` injects
them itself on hosts that cannot (the same mechanism GitHub Pages relies on). The only
visible effect is that the very first load installs the worker and reloads once.

Its MIME defaults are also adequate for a vendored build, which is worth stating
because getting this wrong breaks module loading with a confusing error: checked on
Python 3.8, `.js` and `.mjs` both resolve to `application/javascript` and `.wasm` to
`application/wasm`, all of which browsers accept. `.data` falls through to
`application/octet-stream`, which is what Emscripten wants.

#### ChromeOS, Android, iPad: use the website instead

There is no practical way to run a local server on a managed Chromebook, and the
folder approach does not apply. It is also not needed: **visit the hosted site once
with a network and it keeps working without one** — the service worker caches the app,
the runtimes and each R package as they are used. For a classroom set of Chromebooks
that is the whole offline story, and it needs no files and no setup.

The folder exists for machines that must *never* touch a network, which is a different
requirement from working without one.

### Verifying the isolation

Open DevTools ▸ Network with "offline" forced (or literally unplug the network)
and confirm a full session — load data, run an R analysis that needs a package,
draw a plot — issues **zero cross-origin requests**. The console logs
`[assets] self-hosted (offline) mode …` when local mode is active.

## Work offline — refusing a network you have

Everything above is about whether CrossTab **can** run without a connection.
**Edit ▸ Settings ▸ Privacy ▸ Work offline** is the opposite question: the network
is there and you would rather it were not.

It is enforced, not advised. Every `fetch` from a controlled page goes through
`sw.js`'s fetch handler — same-origin and cross-origin alike — so one branch
there refuses the runtimes, the R packages, the package index, update checks,
Dropbox and WebDAV, remote plugin sources and the transcription model downloads
in one go. Anything already cached keeps working; anything else fails the way it
would with the cable out, and the app's existing offline handling takes over
unchanged.

Three reasons to reach for it:

- a **metered or roaming connection**, where a surprise R-package pull costs money;
- a session with **sensitive data**, where "nothing left the device" should be a
  fact rather than a reading of the source;
- **verifying an air-gapped deployment** really is air-gapped — one click instead
  of DevTools ▸ Network ▸ Offline and a steady hand.

Two things it deliberately does not do, both said out loud in the UI:

- **Loopback is allowed.** `localhost`, `*.localhost`, `127.0.0.0/8` and `::1`
  never leave the machine, so they go through. That is what keeps a locally
  served air-gapped build working with the switch on — its app files and its
  vendored runtimes are exactly these requests. Note the limit: a build served
  from a **LAN address** (`192.168.…`) is not loopback, so with the switch on it
  runs from the Tier-1 cache like any other install, and anything not yet cached
  fails. That is correct — a packet to another machine is a packet — but it is
  worth knowing before you flip it on a lab server.
- **Live collaboration is refused outright.** A WebSocket does not pass through a
  service worker and neither does WebRTC, so the rendezvous is stopped on the
  page side instead (`core/app.js`, `startLive`). The switch says so rather than
  implying a guarantee the worker cannot make.

If the page has no controlling service worker — a first visit before the worker
claims it, or a browser without one — nothing is intercepting anything, and the
Connection row says **"Working offline — NOT in force"** instead of pretending.

A gotcha worth knowing while developing: with the switch on, same-origin files
are served cache-first and never revalidated, so **your code edits will not
arrive**. That is what offline means. Turn it off, or clear the cache.

## What's not covered yet

- **PWA precaching / installable offline app.** `sw.js` currently only injects the
  isolation headers; it does not yet precache `vendor/` for use when even the local
  server is down. Tracked as a follow-up (the `sw.js` TODO). It isn't required for
  the air-gap contract — a local static server already keeps everything on-device.
- **Online-only data importers.** Plugins that fetch remote data (Wikipedia)
  naturally won't work without a network; that's expected and unrelated to the
  core runtimes.
