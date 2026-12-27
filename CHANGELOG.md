# Changelog

All notable changes to this project are documented here.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versioning: [SemVer](https://semver.org/).

## [0.4.0] — 2026-12-26

### Added
- Real-time thinking level in the footer: the current base thinking level (`off`…`max`) is shown in the status line on every session start and whenever the user changes it (`/thinking`, Shift+Tab) or switches models (`/model`). Works with any model, not only `auto/effort`. Uses a separate footer key (`thinking-base`) so it does not conflict with the detailed `route()` status (`think <level> (source) → <model>`) when `auto/effort` is active. If the current model does not support reasoning at all (`reasoning: false`), the footer shows `thinking: off (model has no reasoning)` instead of the user's base level. If no model is chosen yet, only the base level is shown. The footer is updated only when the displayed text actually changes (deduplicated).
- `showBaseThinkingLevel()` exported from the extension entry point.
- `runtime` exported from the extension entry point.
- 7 new unit tests for the real-time footer status (no model, reasoning model, non-reasoning model, default fallback, deduplication, different text, reload cache reset).

### Changed
- Footer status key for the base thinking level changed from `thinking-shift` to `thinking-base` to avoid conflict with the detailed `route()` status.
- `/thinking-shift status` now prints an `effective:` line showing the level actually in effect, taking the model's `reasoning` capability into account.
- Extension `Runtime` interface and `runtime` object are now exported.
- Extension entry point `showBaseThinkingLevel` is now a module-level exported function (was nested inside the extension factory).

## [Unreleased]

### Added
- None yet.

### Added
- `/thinking-shift status` now prints the live routing state: `base` (the level the user selected with `/thinking` or shift+tab) and `last route: think <level> (source) → <model>` — so you can see which exact thinking level is in effect right now, instead of only the "Auto (thinking level)" model name.
- `respectManualSelection` config flag (default `false`). When `true` and the user changed the level manually since the last dispatch, `continuation` holds at `base` instead of auto downshift/upshift (source `held`).
- `holdOnLightReadOnly` config flag (default `false`). When `true`, read-only continuations that used only cheap view commands (`ls`/`grep`/`find`/`glob`/`cat` or read-only `bash`) hold at `base` instead of downshifting to `base − 1`. Heavy reading (`read` / `web_fetch`) still downshifts.
- `router state` write-frequency optimization: `route()` emits a new `RouterState` object (and therefore a `pi.virtual-model-state` session entry) only when `lastLevel`, `consecutiveFailures`, `consecutiveSuccesses` or the per-turn `turnMin`/`turnMax` range actually change; `requests` is no longer bumped on every call.
- Per-turn level range (`turnMin`…`turnMax`) tracked in router state and shown in the status line when the level changed more than once within a turn.
- `pi.on("turn_end")` subscription: records `runtime.lastError` and updates consecutive failure/success counters even when no `retry` request follows.
- Hot-reload of `pi-thinking-shift.json` in `route()` on mtime change — no `/thinking-shift reload` required.
- `thinking-shift probe` now simulates the next `user` and `continuation` dispatch from recent session messages.
- `.dev/test/route.test.ts`: integration tests for `route()` mocking `ExtensionAPI`, `ExtensionContext` and `ModelRouteRequest` (`user` → base, `continuation` read-only → base − 1, `off` → off, no-reasoning model → off, no model → off).

### Changed
- `config.ts`: new `respectManualSelection` and `holdOnLightReadOnly` fields (both default `false`) with validation; `computeSignals()` now also reports `simpleViewOnly`.

- `enabled` config flag (default `true`). When `false`, the extension dispatches the user's base
  thinking level unchanged on every request — a master switch to disable the router without
  editing minLevel/maxLevel.
- `bashReadOnlyPatterns` config option (default `[]`). Bash commands whose text starts with one of
  these prefixes (e.g. `git status`, `ls`, `cat`) are treated as read-only instead of mutating, so
  plain inspection commands no longer block the read-only downshift.
- CI workflow (`.github/workflows/ci.yml`): typecheck + tests on push and pull request.
- Documentation: `README.md` "Architecture note — how Pi applies thinking levels" and "Known
  limitations" sections; `.dev/DESIGN.md` §3.1 "How Pi applies thinking levels (turn boundaries)";
  both explain why manual `/thinking` does not apply mid-turn and that automatic per-request
  routing works by design.
- Documentation: `README.md` and `.dev/DESIGN.md` §14 "Proposed improvements" — a backlog of
  eight non-breaking ideas (respectManualSelection, read/ls/grep distinction, state write
  frequency, probe simulation, hot-reload, turn_end subscription, integration tests, per-turn
  level range in status line).

### Changed

- `estimateOutputBytes` now counts UTF-8 bytes via `Buffer.byteLength(text, "utf8")` instead of
  JavaScript `.length` (UTF-16 code units). Cyrillic, emoji and other multi-byte content no longer
  misreport their size against `readOnlyThreshold`.
- `normalizeConfig` validates `minLevel <= maxLevel`; if violated, both are reset to defaults.
  Negative or non-integer numeric values (`downshiftSteps`, `upshiftSteps`, `readOnlyThreshold`,
  `upshiftOnConsecutiveFailures`, `downshiftOnConsecutiveSuccesses`) fall back to their defaults.
- `JSON.stringify(settings, null, 2)` writes `settings.json` with indentation instead of a single
  line, preserving readability of the user's settings file.
- `runtime.lastError` is cleared on every successful routing path instead of persisting across
  sessions.
- `SELECTABLE_LEVELS` is now an alias of `LEVELS` from `rules.ts` (no duplicated level list).
- The empty `session_shutdown` handler was removed.

### Fixed

- Removed the noisy `pi-thinking-shift: inactive — select "Auto (thinking level)" to enable per-request
  thinking levels.` startup notification. The extension activates automatically via `autoActivate` /
  `defaultToEffort`, so the hint was extra noise on every session start.

### Tests

- 17 new unit tests (93 → 110): read-only `bash` pattern matching, UTF-8 byte counting
  (ASCII/Cyrillic/emoji/mixed), bash command extraction from preceding `toolCall`, config validation
  (`minLevel > maxLevel`, negative numbers, `enabled`, `bashReadOnlyPatterns`).

## [0.2.1] — 2026-12-17

### Fixed

- `supportedLevels`: a model with `reasoning: true` but no thinking level above `off` in
  `thinkingLevelMap` is now treated as non-thinking — the router always dispatches `off`.
  Previously such a model could receive `low`/`medium`/`high`, because `undefined` in the map for
  non-xhigh/max levels meant "supported".

### Changed

- `supportedLevels` moved from `index.ts` to `rules.ts` as a pure exported function (easier to test).

## [0.2.0] — 2026-12-17

### Added

- Adaptive routing flags, all off by default (v0.1.0 behavior is unchanged unless enabled):
  - `downshiftOnNoTools` — downshift on plain-chat continuations with no tool results.
  - `aggressiveReadOnlyDownshift` — extra downshift for 1–2 small read-only tools.
  - `downshiftOnEmptyOutput` — downshift when a tool returned empty output.
  - `upshiftOnMultipleTools` — upshift when ≥ 3 tools ran in one turn.
  - `upshiftOnMutatingSequence` — upshift when ≥ 2 mutating tools ran in one turn.
  - `upshiftOnLargeOutput` — upshift when read-only output exceeds `readOnlyThreshold`.
  - `upshiftOnConsecutiveFailures` — upshift after N consecutive failed turns.
  - `downshiftOnConsecutiveSuccesses` — downshift after N consecutive successful turns.
- Configurable step sizes: `downshiftSteps`, `upshiftSteps`.
- Configurable large-output threshold: `readOnlyThreshold` (default 32 KB).
- `holdOnMutating` — set to `false` to downshift on mutating turns instead of holding at base.
- `defaultToEffort` — when `true`, overwrites `defaultProvider`/`defaultModel` with `auto/effort`
  on every session start, so all new sessions begin with thinking-level routing.
- `computeSignals()` and `ContextSignals` in `rules.ts`: deterministic per-turn signals
  (tool count, mutating/read-only counts, total bytes, empty output, consecutive counters).
- `/thinking-shift probe` now reports step sizes, threshold, `holdOnMutating`, and every adaptive
  flag.
- `.dev/demo-routing.mjs`: before/after routing comparison for the default vs. adaptive config.
- 25 new unit tests (85 total).

### Changed

- Extension entry moved from `./src/index.ts` to `./pi-thinking-shift/index.ts`. Pi derives the
  displayed extension name from the entry folder, so the startup header now shows
  `pi-thinking-shift` instead of a bare `src`. `package.json` `files` and `tsconfig.json`
  `include` follow the new folder.
- `resolveLevel()` now takes a `ContextSignals` argument (defaults to empty signals) and the new
  config fields.
- Status source tags are computed from the net movement: `upshift`, `downshift`, `held` (tool
  results present, no net move), or `base` (no tool results). Previously a combined upshift and
  downshift could report a tag that contradicted the final level.

### Fixed

- Source tag could disagree with the dispatched level when upshift and downshift conditions fired
  in the same turn.

### Removed

- The `src/` directory (contents moved to `pi-thinking-shift/`).
- `.pi/settings.json` with `"packages": [".."]` from the repository; it caused a duplicate
  self-reference for anyone who installed the package.

## [0.1.0] — 2026-12-17

### Added

- Initial release: virtual model `auto/effort` with deterministic per-request thinking-level
  routing (base-anchored offsets, `off` is absolute, effective floor `minimal`).
- Config file `pi-thinking-shift.json` with `minLevel`, `maxLevel`, `directLevel`,
  `downshiftContinuations`, `upshiftOnFailure`, `showStatus`, `autoActivate`, `followModelSwitch`.
- `/thinking-shift` command (`status`, `reload`, `probe`).
- 60 unit tests.
