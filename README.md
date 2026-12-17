# pi-thinking-shift

Deterministic per-request thinking-level routing for Pi. The user selects a base level; the
extension adjusts it per request with fixed rules. No model, no network, no download.

Status: implemented (v0.1.0). Specification: see `.dev/DESIGN.md` (development document, not published).

Repository: <https://github.com/VadimAib/pi-thinking-shift>

## Idea

Pi holds one thinking level per session. This extension keeps the user's level as the base and
applies a small, deterministic offset per request:

- read-only tool results → one step down;
- edits, failures, retries, new user messages → back to the base;
- `off` is absolute: if the user selected `off`, nothing raises it;
- if the user selected above `off`, the extension never lowers to `off` on its own.

The base is changed with shift+tab or `/thinking`. There is no classifier and no local model.

## How it works

The extension registers the virtual model `auto/effort` ("Auto (thinking level)") advertising all
levels `off`…`max`. Pi passes each request through `route()`, which resolves a thinking level from
fixed rules:

| Reason | Evidence | Level | Source |
|--------|----------|-------|--------|
| `user` | — | base | `base` |
| `retry` | — | base | `retry` |
| `continuation` | read-only, small output (< 32 KB) | base − 1 | `downshift` |
| `continuation` | read-only, large output (≥ 32 KB) | base | `held` |
| `continuation` | edit/write/bash/patch | base | `held` |
| `continuation` | failed (isError, stack trace, exit code ≠ 0) | base | `held` |
| `continuation` | failed + `upshiftOnFailure` | base + 1 | `upshift` |
| `continuation` | unknown / no results | base | `base` |
| `direct` | — | clamp(directLevel) | `direct` |
| any | `base === "off"` | `off` | `off` |

Offsets are computed from `base`, not from the previous dispatch — so a read-only streak does not
ratchet down. Five reads give `base − 1` five times, not `base → minimal → off`.

The effective floor for `base > off` is the higher of `minLevel` and `"minimal"`, so the extension
never auto-lowers to `off`.

## Config

`$PI_CODING_AGENT_DIR/pi-thinking-shift.json` (default `~/.pi/agent/pi-thinking-shift.json`).
Missing or invalid files fall back to defaults; a broken file never stops pi from starting.

```json
{
  "minLevel": "off",
  "maxLevel": "max",
  "directLevel": "low",
  "downshiftContinuations": true,
  "upshiftOnFailure": false,
  "showStatus": true,
  "autoActivate": true,
  "followModelSwitch": true
}
```

| Key | Meaning |
|-----|---------|
| `minLevel` | Floor for automatic adjustments. Effective floor is the higher of this and `"minimal"` when `base > off`. |
| `maxLevel` | Ceiling for automatic adjustments. |
| `directLevel` | Level for compaction / extension calls, clamped into [floor, ceiling]. |
| `downshiftContinuations` | Step down after read-only tool results. |
| `upshiftOnFailure` | Step up after a stack trace or non-zero bash exit. |
| `showStatus` | Show the last routing decision in the status line. |
| `autoActivate` | Write `defaultProvider`/`defaultModel` when `defaultModel` is unset. |
| `followModelSwitch` | Treat a physical model picked in `/model` as the routing target. |

## Status line

`think <level> (<source>) → <model>`; when `level !== base`:
`think <level> (base <base>, <source>) → <model>`.

Sources: `base`, `downshift`, `held`, `upshift`, `retry`, `direct`, `off`, `no-thinking`.

## Install

```bash
pi install npm:pi-thinking-shift
```

Then select **"Auto (thinking level)"** in `/model`, or set `defaultProvider: "auto"` and
`defaultModel: "effort"` in `settings.json`. `autoActivate` writes the default only when
`defaultModel` is unset, so an existing real-model default is left alone.

If you previously used `pi-thinking-auto-level`, uninstall it first:

```bash
pi uninstall npm:pi-thinking-auto-level
```

## Usage

```bash
# With an explicit thinking level
pi -e . --thinking high "Read package.json and tell me the name field"

# Follow-up: returns to base
pi -e . "And the version field?"
```

## Commands

`thinking-shift` — status, reload, probe:

```
pi> /thinking-shift status
pi> /thinking-shift reload
pi> /thinking-shift probe
```

## Testing

```bash
npm run typecheck   # tsc --noEmit
npm test            # vitest --run (60 tests)
```

## File layout

```
F:\pi-thinking-shift\
  package.json
  tsconfig.json
  src/
    index.ts      # extension: virtual model, model pick, status
    rules.ts      # pure functions: resolveLevel, offset, continuationKind, bashExitCode
    config.ts     # load/normalize config
  test/
    rules.test.ts
    config.test.ts
  .dev/probe/
    index.ts      # probe that verified Pi API facts
    RESULTS.md    # raw log excerpts
  .dev/DESIGN.md       # specification
  .dev/PROMPT.md       # implementation handoff prompt
  README.md       # this file
```

No runtime dependencies. `@earendil-works/pi-coding-agent` is a peer/dev dependency.

```json
"repository": { "type": "git", "url": "git+https://github.com/VadimAib/pi-thinking-shift.git" },
"homepage": "https://github.com/VadimAib/pi-thinking-shift#readme",
"bugs": { "url": "https://github.com/VadimAib/pi-thinking-shift/issues" }
```

## License

MIT — see [LICENSE](LICENSE).

---

Last updated: 2026-12-17, v0.1.0
