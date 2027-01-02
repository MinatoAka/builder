# Referensi tool terdaftar (generate)

> FILE INI DIGENERATE — jangan edit manual.
> Sumber kebenaran: registrasi tool di `src/index.ts` (`editor.add`).
> Regenerasi: `npm run docs:gen`. Pemeriksaan drift di CI: `npm run docs:check`.

Total tool terdaftar: 44.

## Daftar

| Tool | Deskripsi |
|---|---|
| `builder_write_file` | Write a UI/painter file inside the project after path and JS/TS syntax validation. Prefer this over generic write for UI code. Avoid generic… |
| `builder_preview` | Check the dev preview server, starting it from package.json when it is not running. Returns its URL. |
| `builder_screenshot` | Take a PNG screenshot of the running preview and return the image so the model can see the UI. Without url/route it uses the route/theme set… |
| `builder_get_errors` | Get current build/syntax/runtime errors as a short filtered list {file,line,message} instead of raw logs. |
| `builder_set_route` | Set the preview route builder_screenshot should open next (e.g. /camp/1 or /detail), so the model never guesses URLs. |
| `builder_set_theme` | Set the color scheme (light or dark) applied to builder_screenshot via Chrome prefers-color-scheme emulation. Test both themes without editi… |
| `builder_list_files` | List project files/directories as project-relative paths, respecting .gitignore on git repos, so the model knows the structure without guess… |
| `builder_build_web` | Run the production web build (build script from package.json) and report the output directory. Build logs are filtered into errors, never re… |
| `builder_build_apk` | Build a debug/release APK (Flutter or Gradle, auto-detected) and report the APK path. Huge Gradle logs are filtered into a short errors list… |
| `builder_check_painter` | Validate an existing painter (JS/TS) or SVG file's syntax before preview, without modifying it. Returns {ok, valid} plus filtered errors whe… |
| `builder_clean` | Clean generated artifacts: the detected web output dir (dist/ etc.), node_modules/.vite and other preview/build caches. Stops a plugin-start… |
| `builder_audit_layout` | Audit a preview page for layout problems: horizontal overflow, clipped text, and overlapping elements. Requires a running preview and a brow… |
| `builder_audit_slop_rendered` | Rendered AI-slop audit: computed-style snapshot of the preview page (fonts, gradient text, backdrop blur, decorative blur blobs, uniform bor… |
| `builder_audit_contrast` | Audit text contrast ratios against WCAG thresholds (4.5:1 normal, 3:1 large text). Returns a 0-100 pass score plus issues. Requires a runnin… |
| `builder_audit_accessibility` | Audit a preview page for tap targets under 44px, text under 12px, and images missing alt text. Requires a running preview and a browser. |
| `builder_audit_performance` | Report the web build output size in KB and the preview page load time in ms (current route if set by builder_set_route). For code hotspots (… |
| `builder_audit_apk` | Inspect an APK file: size in MB, granted permission names, and min/target SDK when readable (aapt2 if available, otherwise built-in AndroidM… |
| `builder_audit_secrets` | Scan project files for hardcoded secrets (API keys, tokens, passwords, private keys, credential URLs). Issues carry only file/line/type — ne… |
| `builder_audit_slop` | Statically scan UI files for generic AI-slop patterns: purple-blue gradients, glassmorphism-heavy styling, emoji used as icons, placeholder … |
| `builder_audit_deps` | Audit dependencies for known vulnerabilities and outdated versions: web via npm/pnpm audit+outdated, Go via go list -m -u and govulncheck wh… |
| `builder_audit_web_security` | Audit web security patterns: eval/innerHTML-style XSS risks, insecure http:// resources, and missing/empty CSP. Give dir for static scan, ro… |
| `builder_audit_apk_security` | Security-audit an APK manifest: dangerous permissions, exported components, cleartext traffic, and debuggable flag. permissions lists only t… |
| `builder_tui_capture` | Start a TUI app in tmux PTY (default: go run . if go.mod exists) or re-capture a session; returns screen text. sandbox:true runs in a temp d… |
| `builder_tui_keys` | Send keystrokes (Enter/Down/Tab names or literal text), bracketed paste ({paste:"..."} for long text to modern TUIs), or SGR mouse events (w… |
| `builder_tui_audit` | Audit a TUI screen (live session or pasted text, ANSI welcome): width overflow, garbled encoding, leftover control chars, empty screen, misa… |
| `builder_tui_render` | Render a TUI screen (live builder session or pasted text, ANSI colors preserved) into a self-contained dark-terminal HTML page. Write the ht… |
| `builder_tui_gradient` | Gradient-color text per character (truecolor/256) from preset/stops/from-to, horizontal\\|vertical\\|diagonal. Returns ANSI, HTML preview, col… |
| `builder_tui_screenshot` | Render a TUI screen (live builder session with colors, or pasted ANSI text) to a real PNG file (path returned) in one call — truecolor gradi… |
| `builder_tui_theme_audit` | Audit theme palettes: WCAG contrast text/accent/muted/up/down/warn vs background (status_hint vs status_bg; gradients by worst endpoint), ve… |
| `builder_web_studio` | Web Studio (pilot): one-shot orchestration over the existing preview/screenshot/audit/build tools — ensure preview (or use an explicit url),… |
| `builder_apk_studio` | APK Studio (pilot): build APK (default) or reuse the latest found, static audit (manifest/permissions/size) + APK security audit, and an hon… |
| `builder_tui_studio` | TUI Studio (pilot): one-shot orchestration for terminal UIs in common languages (go/rust/python/typescript/node/v). Auto-detects a run prese… |
| `builder_bench` | Run Go benchmarks (go test -bench -benchmem, ≥5 samples) with per-benchmark aggregates: median/min/mean ns/op, CV + noisy flag (CV>30%), med… |
| `builder_bench_compare` | Compare Go benchmarks between refs (default HEAD~1 vs HEAD) in isolated worktrees, equal samples: benchstat-style median ns/op deltas + CV/n… |
| `builder_bench_cmd` | Time an arbitrary argv command (no shell) over repeated runs with warmup discarded and outlier exclusion (modified z-score/MAD): median/min/… |
| `builder_test_cmd` | Run the test suite or typecheck as an argv command (no shell) and return a structured summary only: ok, kind, exit code, duration, passed/fa… |
| `builder_backtest_sweep` | Sweep a backtest CLI over a config grid (dotted paths) on a temp config copy (original untouched): runs latest dist binary (or builds once) … |
| `builder_tui_matrix` | Theme×size×scenario matrix over live TUI sessions: per cell starts app sandboxed (theme env/config patch), applies key/mouse scenarios, audi… |
| `builder_webfetch` | GET-only URL fetch optimized for model context: retries+backoff (network/429/502/503/504), total/per-attempt timeouts, per-host rate limit, … |
| `builder_ws_probe` | Bounded WebSocket probe for ws:// or wss:// endpoints (separate from builder_webfetch, which is HTTP GET only): opens one connection, option… |
| `builder_worktree` | Manage git worktrees for isolated parallel work: create a detached worktree beside the main repo (sibling <repo>-<name>), list them, or remo… |
| `builder_agents_scaffold` | Plant a project-local AGENTS.md mapping tasks to tools: detects the stack from marker files (go.mod/Cargo.toml/package.json/pyproject.toml),… |
| `builder_git` | One-call sanctioned git sequences that models otherwise chain in shell: action status (short status + last 3 commits) and commit (stage the … |
| `builder_chain` | Run a bounded sequence of argv steps (no shell) in order — the sanctioned replacement for chained shell commands like `gofmt && v test && v … |

## `builder_write_file`

Write a UI/painter file inside the project after path and JS/TS syntax validation. Prefer this over generic write for UI code. Avoid generic AI-slop aesthetics (purple-blue gradients, glassmorphism everywhere, emoji icons, placeholder copy); builder_audit_slop flags them afterward.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `path` | string | ya | File path inside the project (relative or absolute) |
| `content` | string | ya | Full file content |

Output (properti teratas): `ok`, `path`, `errors`, `error`

## `builder_preview`

Check the dev preview server, starting it from package.json when it is not running. Returns its URL.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `port` | integer |  | Port to check (default: config/5173) |

Output (properti teratas): `ok`, `url`, `running`, `started`, `error`

## `builder_screenshot`

Take a PNG screenshot of the running preview and return the image so the model can see the UI. Without url/route it uses the route/theme set by builder_set_route/builder_set_theme. Image size is clamped to a pixel budget (max 1600x1200, 1.2MP) so screenshot token cost stays bounded.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `url` | string |  | Absolute http(s) URL, or a route like /canvas |
| `route` | string |  | Route on the preview server, e.g. /canvas (ignored if url given) |
| `width` | integer |  | Viewport width (default: screenshotWidth option, clamped to pixel budget) |
| `height` | integer |  | Viewport height (default: screenshotHeight option, clamped to pixel budget) |

Output (properti teratas): `ok`, `file`, `error`

## `builder_get_errors`

Get current build/syntax/runtime errors as a short filtered list {file,line,message} instead of raw logs.

Input: _(tanpa properti)_

Output (properti teratas): `ok`, `errors`

## `builder_set_route`

Set the preview route builder_screenshot should open next (e.g. /camp/1 or /detail), so the model never guesses URLs.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `route` | string | ya | In-app route, e.g. /detail or /camp/1 (leading slash optional) |

Output (properti teratas): `ok`, `route`, `error`

## `builder_set_theme`

Set the color scheme (light or dark) applied to builder_screenshot via Chrome prefers-color-scheme emulation. Test both themes without editing theme files.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `theme` | light \| dark \| auto | ya | "light", "dark", or "auto" to unset the stored theme |

Output (properti teratas): `ok`, `theme`, `error`

## `builder_list_files`

List project files/directories as project-relative paths, respecting .gitignore on git repos, so the model knows the structure without guessing filenames. Optional ext/pattern/type narrow the listing.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `dir` | string |  | Optional sub-directory to list (default: project root) |
| `ext` | string |  | Optional extension filter for files, e.g. .go (directories always included) |
| `pattern` | string |  | Optional regex matched against file/directory basenames (smart-case: insensitive unless pattern has uppercase) |
| `type` | file \| dir \| exec |  | Optional entry type filter: files only, directories only, or executable files only |

Output (properti teratas): `ok`, `files`, `truncated`, `error`

## `builder_build_web`

Run the production web build (build script from package.json) and report the output directory. Build logs are filtered into errors, never returned raw.

Input: _(tanpa properti)_

Output (properti teratas): `ok`, `dir`, `errors`, `error`

## `builder_build_apk`

Build a debug/release APK (Flutter or Gradle, auto-detected) and report the APK path. Huge Gradle logs are filtered into a short errors list.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `type` | debug \| release |  | "debug" (default) or "release" |

Output (properti teratas): `ok`, `apk`, `errors`, `error`

## `builder_check_painter`

Validate an existing painter (JS/TS) or SVG file's syntax before preview, without modifying it. Returns {ok, valid} plus filtered errors when invalid.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `path` | string | ya | File path inside the project to check |

Output (properti teratas): `ok`, `valid`, `checked`, `errors`, `error`

## `builder_clean`

Clean generated artifacts: the detected web output dir (dist/ etc.), node_modules/.vite and other preview/build caches. Stops a plugin-started preview server first. Source files are never touched.

Input: _(tanpa properti)_

Output (properti teratas): `ok`, `removed`, `error`

## `builder_audit_layout`

Audit a preview page for layout problems: horizontal overflow, clipped text, and overlapping elements. Requires a running preview and a browser.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `route` | string |  | In-app route to audit, e.g. /detail (default: route set by builder_set_route) |

Output (properti teratas): `ok`, `issues`, `total_issues`, `truncated`, `error`

## `builder_audit_slop_rendered`

Rendered AI-slop audit: computed-style snapshot of the preview page (fonts, gradient text, backdrop blur, decorative blur blobs, uniform border radius, centered hero, identical sibling cards, emoji icons) scored by deterministic rules. Complements builder_audit_slop (source text). Requires a running preview and a browser.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `route` | string |  | In-app route to audit, e.g. /detail (default: route set by builder_set_route) |

Output (properti teratas): `ok`, `issues`, `total_issues`, `truncated`, `error`

## `builder_audit_contrast`

Audit text contrast ratios against WCAG thresholds (4.5:1 normal, 3:1 large text). Returns a 0-100 pass score plus issues. Requires a running preview and a browser.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `route` | string |  | In-app route to audit, e.g. /detail (default: route set by builder_set_route) |

Output (properti teratas): `ok`, `score`, `issues`, `total`, `truncated`, `error`

## `builder_audit_accessibility`

Audit a preview page for tap targets under 44px, text under 12px, and images missing alt text. Requires a running preview and a browser.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `route` | string |  | In-app route to audit, e.g. /detail (default: route set by builder_set_route) |

Output (properti teratas): `ok`, `issues`, `total_issues`, `truncated`, `error`

## `builder_audit_performance`

Report the web build output size in KB and the preview page load time in ms (current route if set by builder_set_route). For code hotspots (N+1, blocking calls) use reviewer_performance.

Input: _(tanpa properti)_

Output (properti teratas): `ok`, `bundle_kb`, `load_ms`, `error`

## `builder_audit_apk`

Inspect an APK file: size in MB, granted permission names, and min/target SDK when readable (aapt2 if available, otherwise built-in AndroidManifest parser).

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `apk_path` | string | ya | APK path inside the project |

Output (properti teratas): `ok`, `apk_mb`, `permissions`, `sdk`, `error`

## `builder_audit_secrets`

Scan project files for hardcoded secrets (API keys, tokens, passwords, private keys, credential URLs). Issues carry only file/line/type — never the secret value.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `dir` | string |  | Optional sub-directory to scan (default: project root) |

Output (properti teratas): `ok`, `issues`, `truncated`, `error`

## `builder_audit_slop`

Statically scan UI files for generic AI-slop patterns: purple-blue gradients, glassmorphism-heavy styling, emoji used as icons, placeholder copy, and generic AI marketing phrases. Design checklist (low/medium), not a verdict — deliberate brand styles may ignore it.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `dir` | string |  | Optional sub-directory to scan (default: project root) |

Output (properti teratas): `ok`, `issues`, `truncated`, `error`

## `builder_audit_deps`

Audit dependencies for known vulnerabilities and outdated versions: web via npm/pnpm audit+outdated, Go via go list -m -u and govulncheck when available.

Input: _(tanpa properti)_

Output (properti teratas): `ok`, `issues`, `error`

## `builder_audit_web_security`

Audit web security patterns: eval/innerHTML-style XSS risks, insecure http:// resources, and missing/empty CSP. Give dir for static scan, route for the running preview, or both. With a route it also runs a runtime audit in headless Chrome: actual response headers (CSP enforced vs report-only, HSTS, nosniff, framing), cookie flags set at runtime, mixed content and third-party scripts actually loaded, inline scripts/handlers and embedded frames. For hardcoded secrets use builder_audit_secrets; for general code-security patterns use reviewer_security.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `route` | string |  | In-app route on the running preview to fetch (CSP + loaded scripts) |
| `dir` | string |  | Sub-directory to statically scan (default: whole project when no route) |

Output (properti teratas): `ok`, `issues`, `error`

## `builder_audit_apk_security`

Security-audit an APK manifest: dangerous permissions, exported components, cleartext traffic, and debuggable flag. permissions lists only the dangerous ones found.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `apk_path` | string | ya | APK path inside the project |

Output (properti teratas): `ok`, `permissions`, `issues`, `sdk`, `error`

## `builder_tui_capture`

Start a TUI app in tmux PTY (default: go run . if go.mod exists) or re-capture a session; returns screen text. sandbox:true runs in a temp dir with copied configs (config.json + JS manifests) so the real project is untouched; stop reports sandbox_changed_files. Requires tmux.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `command` | array<string> |  | Command argv to run in the pane (default: go run . when go.mod exists; in a sandbox the default becomes go run <project abs path>) |
| `session` | string |  | Existing session from builder_tui_capture to re-capture |
| `cols` | integer |  |  |
| `rows` | integer |  |  |
| `waitMs` | integer |  | Settle wait, or timeout upper bound when waitFor is given (default 15000 with waitFor, else 4000) |
| `pollMs` | integer |  | Screen polling interval (default 200) |
| `adaptive` | boolean |  | Back polling off x2 on unchanged screens up to maxPollMs, reset on change (default false) |
| `maxPollMs` | integer |  |  |
| `waitFor` | string |  | Regex (invalid regex = literal substring) expected in the plain screen; polling stops as soon as it matches, or at waitMs timeout with condition_met:false |
| `stop` | boolean |  | Kill the session after capturing (sandbox diff reported and temp dir removed) |
| `color` | boolean |  | Also return screen_ansi with ANSI color/style sequences (screen stays plain text) |
| `output` | full \| plain \| lines |  | Screen shaping: full (default; screen + screen_ansi when color), plain (plain screen only, no ANSI), lines (no screen field, line count only — context-lean capture loops) |
| `scrollbackLines` | integer |  | Also capture this many history lines above the visible pane on the final capture (default 0 = visible pane only; polling/waitFor stays on the visible pane) |
| `env` | object (pola bebas) |  | Extra environment variables for the pane process, e.g. {"TERM":"xterm-256color","NO_COLOR":"1"} to force color-profile fallbacks deterministically |
| `sandbox` | boolean |  | Run in a temp-dir sandbox with copied config files so the app cannot modify real project files (uses latest dist binary, or builds once into the sandbox for Go projects) |
| `sandboxFiles` | array<string> |  | Project-relative files/dirs to copy into the sandbox (implies sandbox; default config.json + JS manifests when present) |

Output (properti teratas): `ok`, `session`, `stopped`, `session_alive`, `cols`, `rows`, `lines`, `screen`, `screen_ansi`, `condition_met`, `sandbox_dir`, `sandbox_changed_files`, `truncated`, `error`

## `builder_tui_keys`

Send keystrokes (Enter/Down/Tab names or literal text), bracketed paste ({paste:"..."} for long text to modern TUIs), or SGR mouse events (wheel/click/move/drag with from_x/from_y) to a TUI session, wait, return fresh screen. Keys may be {key, repeat, intervalMs} (repeats sent as separate events, 100ms default gap; apps with slow input reads that coalesce batched bytes into one event — e.g. V term.ui — may need intervalMs 300-500 for strict sequencing). Sandbox stop reports sandbox_changed_files.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `session` | string | ya | Session name from builder_tui_capture |
| `keys` | array |  | Keys to send, e.g. ["Down", "Enter"], [{"key":"j","repeat":6},"pagedown"], or [{"paste":"long text here"}] for bracketed paste |
| `mouse` | object |  |  |
| `resize` | object |  | Resize the live session window first (SIGWINCH to the app), then send keys/mouse |
| `waitFor` | string |  | Regex/substring expected in the plain screen after the events; wait until it appears or waitMs elapses (condition_met reports which) |
| `waitMs` | integer |  |  |
| `pollMs` | integer |  | Screen polling interval after events (default 200) |
| `adaptive` | boolean |  | Back polling off on unchanged screens up to maxPollMs (default false) |
| `maxPollMs` | integer |  |  |
| `stop` | boolean |  | Kill the session after capturing (sandbox diff reported and temp dir removed) |
| `color` | boolean |  | Also return screen_ansi with ANSI color/style sequences (screen stays plain text) |
| `keyDelayMs` | integer |  | Default inter-key gap for this call in ms (default 100; per-item intervalMs still wins). Raise to 300-500 for apps that coalesce fast key sequences into one event |
| `waitAfterKeysMs` | integer |  | Explicit settle sleep after all events are sent, before screen polling starts (default 0). Avoids capturing a mid-redraw frame |
| `output` | full \| plain \| lines |  | Screen shaping: full (default), plain (no screen_ansi), lines (no screen field, line count only) |

Output (properti teratas): `ok`, `session`, `stopped`, `session_alive`, `cols`, `rows`, `lines`, `screen`, `screen_ansi`, `condition_met`, `sandbox_dir`, `sandbox_changed_files`, `truncated`, `error`

## `builder_tui_audit`

Audit a TUI screen (live session or pasted text, ANSI welcome): width overflow, garbled encoding, leftover control chars, empty screen, misaligned borders, trailing whitespace, mixed tab/space. Returns ANSI color/style stats (fg/bg counts, bold/dim/italic/underline, truecolor).

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `session` | string |  | Live session to capture and audit |
| `screen` | string |  | Screen text to audit instead of a live session |
| `cols` | integer |  |  |

Output (properti teratas): `ok`, `issues`, `total_issues`, `truncated`, `lines`, `cols`, `colors`, `error`

## `builder_tui_render`

Render a TUI screen (live builder session or pasted text, ANSI colors preserved) into a self-contained dark-terminal HTML page. Write the html to a file with builder_write_file, then preview/screenshot it to judge the TUI look visually.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `session` | string |  | Live session to capture (with colors) and render |
| `screen` | string |  | Screen text to render instead of a live session (ANSI sequences honored) |
| `title` | string |  | HTML page title (default: TUI) |

Output (properti teratas): `ok`, `html`, `truncated`, `error`

## `builder_tui_gradient`

Gradient-color text per character (truecolor/256) from preset/stops/from-to, horizontal\|vertical\|diagonal. Returns ANSI, HTML preview, color stats. language:"go" also returns snippet_go: dependency-free Go package (tuigradient.Text/PresetText/Gradient), e.g. paste to internal/tuigradient/gradient.go.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `text` | string | ya | Plain text to colorize (max 2000 chars; existing ANSI is stripped) |
| `from` | string |  | Start color hex #rrggbb (with to) |
| `to` | string |  | End color hex #rrggbb (with from) |
| `stops` | array<string> |  | 2-8 hex stops across the gradient (overrides from/to) |
| `preset` | string |  | Preset name: sunset, ocean, aurora, forest, ember, mono (overrides stops/from/to) |
| `direction` | horizontal \| vertical \| diagonal |  | Gradient direction (default horizontal) |
| `mode` | truecolor \| 256 |  | truecolor RGB sequences (default) or quantized 256-color sequences |
| `background` | boolean |  | Color the background instead of the foreground |
| `language` | ansi \| go |  | "go" also returns snippet_go: a stdlib-only Go tuigradient package with the same gradient logic |
| `title` | string |  | HTML preview title (default: TUI Gradient) |

Output (properti teratas): `ok`, `ansi`, `plain`, `html`, `colors`, `snippet_go`, `presets`, `error`

## `builder_tui_screenshot`

Render a TUI screen (live builder session with colors, or pasted ANSI text) to a real PNG file (path returned) in one call — truecolor gradients included. With compare:true on a session, also reports changed lines/cells vs the previous screenshot of that session. Uses the installed headless browser; the older tui_render -> write -> preview -> screenshot chain still works.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `session` | string |  | Live session to capture (with colors) and screenshot |
| `screen` | string |  | Screen text (ANSI honored) to screenshot instead of a live session |
| `outFile` | string |  | PNG path inside the project (default: temp dir) |
| `title` | string |  |  |
| `width` | integer |  |  |
| `height` | integer |  |  |
| `compare` | boolean |  | Session only: diff vs previous screenshot of this session (changed lines/cells + previous file) |

Output (properti teratas): `ok`, `file`, `width`, `height`, `cols`, `lines`, `previous_file`, `changed_lines`, `changed_cells`, `lines_before`, `compare_available`, `error`

## `builder_tui_theme_audit`

Audit theme palettes: WCAG contrast text/accent/muted/up/down/warn vs background (status_hint vs status_bg; gradients by worst endpoint), verdicts pass>=4.5/warn>=3, protanopia/deuteranopia sim of up/down/warn. Input: inline themes, single palette, or project JSON file.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `themes` | object (pola bebas) |  | Map theme name -> palette {background, text, accent, muted, up, down, warn, status_hint, status_bg}; values are hex strings or hex arrays (gradient endpoints) |
| `palette` | object (pola bebas) |  | Single palette (name via name input) |
| `name` | string |  | Name for a single palette (default: default) |
| `themesFile` | string |  | Project-relative JSON file holding {themes:{...}} or a direct name->palette map |
| `defaultBackground` | string |  | Assumed background hex for themes without one (default #000000; assumption is reported per theme) |

Output (properti teratas): `ok`, `thresholds`, `themes`, `error`

## `builder_web_studio`

Web Studio (pilot): one-shot orchestration over the existing preview/screenshot/audit/build tools — ensure preview (or use an explicit url), screenshot, run selected audits (layout/contrast/accessibility/performance/web_security/secrets/slop, deps on request), optional web build. Audit errors are reported per audit; findings are the report content, not studio failures — unless failOnSlop is set, which withholds the optional build and reports fix suggestions (no auto-fixes).

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `url` | string |  | Explicit http(s) target (screenshot only; DOM audits follow project preview+route) |
| `route` | string |  | Route to set/audit (default: saved route or /) |
| `port` | integer |  |  |
| `preview` | boolean |  | Force preview ensure even with explicit url (default false when url given) |
| `screenshot` | boolean |  | Capture a PNG screenshot (default true) |
| `width` | integer |  |  |
| `height` | integer |  |  |
| `audits` | array<string> |  | Subset of layout\|contrast\|accessibility\|performance\|web_security\|secrets\|slop\|slop_rendered\|deps |
| `dir` | string |  | Subdir for static audits (secrets/slop/web_security) |
| `build` | boolean |  | Also run builder_build_web at the end (default false) |
| `failOnSlop` | boolean |  | Treat slop findings at/above slopThreshold as studio failure and withhold the optional build (default false) |
| `slopThreshold` | string |  | low \| medium (default medium; low also gates low-severity findings) |
| `knownSlopFailures` | array<string> |  | Accepted known slop issue keys 'type\|file' treated as baseline debt (never reported clean) |
| `acceptKnownSlop` | boolean |  | Proceed despite baseline-only slop findings; verdict passed_with_known_failures and ok stays false (default false) |

Output (properti teratas): `ok`, `url`, `route`, `screenshot`, `audits`, `build`, `errors`, `error`

## `builder_apk_studio`

APK Studio (pilot): build APK (default) or reuse the latest found, static audit (manifest/permissions/size) + APK security audit, and an honest runtime detection (adb/device presence only — no fabricated runtime screenshots). failOnSlop scans the source before building and withholds the build when triggered, with fix suggestions only.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `type` | string |  | debug \| release (default debug) |
| `build` | boolean |  | Build first (default true); false reuses the latest APK in build output |
| `audit` | boolean |  | Run audit_apk + audit_apk_security (default true) |
| `failOnSlop` | boolean |  | Scan source slop before building; withhold the build when findings reach slopThreshold (default false) |
| `slopThreshold` | string |  | low \| medium (default medium; low also gates low-severity findings) |
| `knownSlopFailures` | array<string> |  | Accepted known slop issue keys 'type\|file' treated as baseline debt (never reported clean) |
| `acceptKnownSlop` | boolean |  | Proceed despite baseline-only slop findings; verdict passed_with_known_failures and ok stays false (default false) |

Output (properti teratas): `ok`, `type`, `apk`, `apk_mb`, `audit`, `audit_security`, `runtime`, `errors`, `error`

## `builder_tui_studio`

TUI Studio (pilot): one-shot orchestration for terminal UIs in common languages (go/rust/python/typescript/node/v). Auto-detects a run preset from project markers or takes an explicit command, captures the live screen, audits it, optionally sends keys, runs persistent multi-capture steps (capture→events/resize→wait→capture in one session), screenshots, and runs the size/theme matrix; returns one report. The tmux capture layer is language-agnostic (Go Bubble Tea, Rust ratatui, Python Textual, TS OpenTUI all render ANSI). Optional failOnSlop gate marks the report failed and lists fix suggestions; nothing is auto-fixed.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `dir` | string |  | Project subdir for preset detection (default: project root; execution cwd stays project root — subdir needs explicit command) |
| `lang` | string |  | go \| rust \| python \| typescript \| node \| v \| auto (default auto-detect) |
| `command` | array<string> |  | Explicit run command array; overrides the detected preset |
| `cols` | integer |  |  |
| `rows` | integer |  |  |
| `waitMs` | integer |  |  |
| `waitFor` | string |  | Wait until screen text matches this pattern/substring |
| `keys` | array |  | Optional key/mouse steps forwarded to builder_tui_keys (strings like "Down", {key, repeat, intervalMs} objects, {paste} bracketed paste; mouse supports drag with from_x/from_y) |
| `mouse` | object (pola bebas) |  |  |
| `steps` | array<object> |  | Persistent multi-capture steps in ONE session: capture → step events/resize → wait → capture again (1-20 steps). Mutually exclusive with top-level keys/mouse; matrix still uses top-level keys/mouse per fresh session |
| `keyDelayMs` | integer |  | Default inter-key gap forwarded to key steps (default 100) |
| `waitAfterKeysMs` | integer |  | Settle sleep after key/mouse steps before capture polling (default 0) |
| `output` | full \| plain \| lines |  | Screen shaping for the report and step screens: full (default), plain, lines (no screen fields, counts only) |
| `env` | object (pola bebas) |  |  |
| `screenshot` | boolean |  | Capture a PNG screenshot of the screen (default true) |
| `matrix` | boolean |  | Also run the size/theme matrix (default: only when sizes/themes given) |
| `sizes` | array<object> |  |  |
| `themes` | array<object> |  |  |
| `goldenDir` | string |  |  |
| `keepSession` | boolean |  | Keep the tmux session alive after the report (default false) |
| `failOnSlop` | boolean |  | Mark the report failed when slop findings reach slopThreshold; suggestions only, no auto-fixes (default false) |
| `slopThreshold` | string |  | low \| medium (default medium; TUI slop findings are low, so set low to gate them) |
| `knownSlopFailures` | array<string> |  | Accepted known slop issue keys 'type\|file' treated as baseline debt (never reported clean) |
| `acceptKnownSlop` | boolean |  | Proceed despite baseline-only slop findings; verdict passed_with_known_failures and ok stays false (default false) |

Output (properti teratas): `ok`, `lang`, `preset_source`, `command`, `session`, `session_kept`, `stopped`, `steps`, `lines`, `screen`, `audit`, `screenshot`, `matrix`, `error`

## `builder_bench`

Run Go benchmarks (go test -bench -benchmem, ≥5 samples) with per-benchmark aggregates: median/min/mean ns/op, CV + noisy flag (CV>30%), median B/op + allocs/op (primary metric). For TUI frame-cost regressions.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `pattern` | string |  | Benchmark regex (default: .) |
| `pkg` | string |  | Package pattern (default: ./...) |
| `count` | integer |  | Samples per benchmark (default 5, minimum enforced 5) |
| `timeoutMs` | integer |  |  |

Output (properti teratas): `ok`, `rows`, `summary`, `error`

## `builder_bench_compare`

Compare Go benchmarks between refs (default HEAD~1 vs HEAD) in isolated worktrees, equal samples: benchstat-style median ns/op deltas + CV/noisy, B/op + allocs/op deltas, allocation-regression gate. Optional top-15 pprof (CPU/mem, self/total) from head run.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `baseRef` | string |  | Base git ref (default HEAD~1) |
| `headRef` | string |  | Head git ref (default HEAD) |
| `pattern` | string |  | Benchmark regex (default: .) |
| `pkg` | string |  | Package pattern (default: ./...) |
| `count` | integer |  | Samples per benchmark, same for both refs (default 5, minimum enforced 5) |
| `timeoutMs` | integer |  |  |
| `pprof` | boolean |  | Collect top-15 cpu/mem pprof functions from the head run (default true) |

Output (properti teratas): `ok`, `base_ref`, `head_ref`, `samples_per_benchmark`, `comparisons`, `regressions_allocs`, `pprof_cpu_top`, `pprof_mem_top`, `pprof_errors`, `gate`, `error`

## `builder_bench_cmd`

Time an arbitrary argv command (no shell) over repeated runs with warmup discarded and outlier exclusion (modified z-score/MAD): median/min/mean/stddev in ms, plus an optional compare command with median delta vs main. Optional prepare argv runs untimed before every execution.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `command` | array<string> | ya | Argv to time, e.g. ["node", "script.js"] |
| `compare` | array<string> |  | Optional second argv compared against main (median delta %) |
| `prepare` | array<string> |  | Optional untimed argv run before every execution |
| `runs` | integer |  | Timed runs (default 7) |
| `warmup` | integer |  | Untimed warmup executions discarded from stats (default 1) |
| `timeoutMs` | integer |  | Per-execution timeout (default 60000) |

Output (properti teratas): `ok`, `runs`, `warmup`, `main`, `compare`, `error`

## `builder_test_cmd`

Run the test suite or typecheck as an argv command (no shell) and return a structured summary only: ok, kind, exit code, duration, passed/failed/skipped/total counts, and capped failure lines. Passing output is parsed streaming and never loaded whole. Without command, auto-detects go test / package.json scripts.test / pytest, or go vet / local tsc --noEmit for kind typecheck.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `command` | array<string> |  | Explicit argv, e.g. ["go", "test", "./..."] or ["npm", "test"] (default: auto-detect) |
| `kind` | test \| typecheck |  | What is being run (default test); affects auto-detection only |
| `timeoutMs` | integer |  | Timeout in ms (default 300000) |
| `maxFailures` | integer |  | Failure lines to keep (default 20) |

Output (properti teratas): `ok`, `kind`, `command`, `code`, `duration_ms`, `timed_out`, `aborted`, `passed`, `failed`, `skipped`, `total`, `failures`, `failures_truncated`, `error`

## `builder_backtest_sweep`

Sweep a backtest CLI over a config grid (dotted paths) on a temp config copy (original untouched): runs latest dist binary (or builds once) per symbol, returns compact table (trades, winrate, median/avg return, TP1 rate, invalidations, split-half + overfit flag, optional fee scenarios).

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `symbols` | array<string> | ya | Pairs to sweep, e.g. ["BNB/IDR","BTC/IDR"] (max 20) |
| `grid` | object (pola bebas) |  | Config overrides: dotted path -> scalar values, e.g. {"signal.zone_pct":[2,3],"signal.require_sma200":[true,false]} (max 6 dims, cartesian cap 64 combos) |
| `feeScenarios` | array<object> |  | Fee scenarios applied per trade on top of the base run (default: one zero-fee base scenario) |
| `binary` | string |  | Executable inside the project (default: latest dist binary, else one-time Go build into temp) |
| `configPath` | string |  | Config file inside the project to copy and override (default config.json) |
| `splitHalf` | boolean |  | Split trades at the midpoint date and flag overfit risk (default true) |
| `timeoutMs` | integer |  |  |
| `outFile` | string |  | Optional artifact path inside the project (.json or .csv) receiving the full rows |

Output (properti teratas): `ok`, `rows`, `errors`, `out_file`, `error`

## `builder_tui_matrix`

Theme×size×scenario matrix over live TUI sessions: per cell starts app sandboxed (theme env/config patch), applies key/mouse scenarios, audits width overflow, counts ANSI bytes, optional screenshots+golden compare. One row per cell; fails on overflow.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `command` | array<string> |  | Command argv per cell (default: go run / script detection like tui_capture) |
| `themes` | array |  | Themes to try (default: one unnamed run) |
| `sizes` | array<object> |  | Terminal sizes (default 80x24) |
| `scenarios` | array<object> |  | Key/mouse scenarios applied per cell (default: one empty scenario) |
| `env` | object (pola bebas) |  | Base env merged under each theme's env |
| `sandbox` | boolean |  | Force sandboxing for every cell (theme configPatch implies it) |
| `sandboxFiles` | array<string> |  |  |
| `waitMs` | integer |  |  |
| `screenshot` | boolean |  | Also render a PNG per cell (to goldenDir as <theme>-<cols>x<rows>-<n>.png, else temp) |
| `goldenDir` | string |  | Project-relative dir for golden PNGs (existing files are compared byte-for-byte, then overwritten) |

Output (properti teratas): `ok`, `cells`, `failures`, `rows`, `error`

## `builder_webfetch`

GET-only URL fetch optimized for model context: retries+backoff (network/429/502/503/504), total/per-attempt timeouts, per-host rate limit, cookie jar, bounded redirects, byte cap. Cloudflare challenge: one rendered retry via Lightpanda over CDP when installed (browserFallback:false disables; without Lightpanda the direct result is returned with a structured error). Returns status, final URL, headers, text (markdown\|text\|html) + via:direct\|lightpanda. URL credentials rejected; direct path executes no JS (scripts stripped); uncleared Cloudflare challenges return a structured handoff (waiting_on_user) for manual completion and retry.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `url` | string | ya | http/https URL to fetch |
| `format` | markdown \| text \| html |  | Output format (default markdown) |
| `timeoutMs` | integer |  |  |
| `attemptTimeoutMs` | integer |  | Per-attempt timeout (0 = follow total timeout) |
| `retries` | integer |  | Extra attempts after the first (default 2) |
| `baseDelayMs` | integer |  |  |
| `minIntervalMs` | integer |  | Minimum spacing between requests to the same origin |
| `maxRedirects` | integer |  |  |
| `maxBytes` | integer |  |  |
| `userAgent` | string |  |  |
| `headers` | object (pola bebas) |  |  |
| `browserFallback` | boolean |  | On a detected Cloudflare challenge (403/429/503), retry once via Lightpanda (CDP) and wait out the challenge (default true; needs a local lightpanda binary) |

Output (properti teratas): `ok`, `status`, `url`, `content_type`, `headers`, `text`, `truncated`, `attempts`, `redirects`, `via`, `error`

## `builder_ws_probe`

Bounded WebSocket probe for ws:// or wss:// endpoints (separate from builder_webfetch, which is HTTP GET only): opens one connection, optionally sends one explicit initial message, listens for a bounded duration/frame count, then closes. No reconnect. Frame payloads are returned only with includePayload:true (capped). URL credentials rejected.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `url` | string | ya | ws:// or wss:// endpoint URL |
| `durationMs` | integer |  | Listen duration (default 5000) |
| `maxFrames` | integer |  | Max frames to keep (default 10) |
| `sendMessage` | — |  | Optional one initial message: string, or object serialized as JSON (max 16384 chars) |
| `includePayload` | boolean |  | Include text frame payloads, capped (default false: kind+bytes only) |

Output (properti teratas): `ok`, `url`, `connected`, `protocol`, `sent`, `duration_ms`, `frames`, `frames_truncated`, `error`

## `builder_worktree`

Manage git worktrees for isolated parallel work: create a detached worktree beside the main repo (sibling <repo>-<name>), list them, or remove one (registered check first; force only on request). Keeps parallel agents/subagents from editing the same working tree.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `action` | create \| list \| remove | ya |  |
| `name` | string |  | Worktree slug [a-z0-9][a-z0-9_-]{0,40}, e.g. fix-sesi-1 (create/remove) |
| `ref` | string |  | Git ref to detach at (create, default HEAD) |
| `force` | boolean |  | Allow removing a dirty worktree (remove only) |

Output (properti teratas): `ok`, `action`, `name`, `path`, `ref`, `main`, `worktrees`, `error`

## `builder_agents_scaffold`

Plant a project-local AGENTS.md mapping tasks to tools: detects the stack from marker files (go.mod/Cargo.toml/package.json/pyproject.toml), writes the mapping (read/edit tools, builder_test_cmd for targeted tests, CI for full suites, reviewer_/deployer_/memory_ flows), refuses to overwrite an existing AGENTS.md unless force:true, and ensures /AGENTS.md is in the project's .gitignore. Idempotent gitignore handling; read-only detection first, one file written.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `path` | string |  | Project-relative target directory (default: project root) |
| `force` | boolean |  | Overwrite an existing AGENTS.md (default false) |

Output (properti teratas): `ok`, `path`, `stacks`, `gitignore`, `state_line`, `error`

## `builder_git`

One-call sanctioned git sequences that models otherwise chain in shell: action status (short status + last 3 commits) and commit (stage the listed files, then commit with message — argv only, no shell). Use this instead of `git add … && git commit …` chains. Release tagging/publishing stays with deployer (deployer_tag/github_release).

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `action` | status \| commit | ya |  |
| `files` | array<string> |  | Files to stage for commit (required for commit; ["."] stages everything — be deliberate) |
| `message` | string |  | Commit message (required for commit, max 500 chars) |

Output (properti teratas): `ok`, `action`, `sha`, `files`, `status`, `recent`, `state_line`, `error`

## `builder_chain`

Run a bounded sequence of argv steps (no shell) in order — the sanctioned replacement for chained shell commands like `gofmt && v test && v build` in repetitive work loops. Max 8 steps, stops at the first failure unless continueOnError:true; returns per-step code/duration/output tail. Each step is a structured argv array, never shell-parsed.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `steps` | array<array> | ya | Ordered argv steps, e.g. [["gofmt","-w","vtui"],["v","test","vtui/"]] (1-8 steps) |
| `timeoutMs` | integer |  | Per-step timeout (default 120000) |
| `continueOnError` | boolean |  | Keep running later steps after a failure (default false) |

Output (properti teratas): `ok`, `steps`, `state_line`, `error`
