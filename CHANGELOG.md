# Changelog

All notable changes to this project are documented here.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versioning: [SemVer](https://semver.org/).

## [0.2.1] — 2026-12-17

### Fixed

- `supportedLevels`: модель с `reasoning: true`, но без ни одного уровня мышления выше `off`
  в `thinkingLevelMap` теперь трактуется как не思考щая — роутер всегда диспатчит `off`.
  Ранее такая модель могла получить `low`/`medium`/`high`, потому что `undefined` в карте
  для не-xhigh/max уровней означало "поддерживается".

### Changed

- `supportedLevels` перенесён из `index.ts` в `rules.ts` как чистая экспортируемая функция
  (легче тестировать).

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
