# pi-thinking-shift

Deterministic per-request thinking-level routing for Pi. The user selects a base level; the
extension adjusts it per request with fixed rules. No model, no network, no download.

Status: implemented (v0.2.0). Specification: see `.dev/DESIGN.md` (development document, not published).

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
fixed rules.

### Base rules (always on)

| Reason | Evidence | Level | Source |
|--------|----------|-------|--------|
| `user` | — | base | `base` |
| `retry` | — | base | `retry` |
| `continuation` | read-only, total output < `readOnlyThreshold` (32 KB) | base − `downshiftSteps` | `downshift` |
| `continuation` | read-only, total output ≥ `readOnlyThreshold` | base | `held` |
| `continuation` | edit/write/bash/patch | base | `held` |
| `continuation` | failed (isError, stack trace, exit code ≠ 0) | base | `held` |
| `continuation` | failed + `upshiftOnFailure` | base + `upshiftSteps` | `upshift` |
| `continuation` | unknown tool / no results | base | `base` |
| `direct` | — | clamp(directLevel) | `direct` |
| any | `base === "off"` | `off` | `off` |

Offsets are computed from `base`, not from the previous dispatch — so a read-only streak does not
ratchet down. Five reads give `base − 1` five times, not `base → minimal → off`.

The effective floor for `base > off` is the higher of `minLevel` and `"minimal"`, so the extension
never auto-lowers to `off`.

### Adaptive rules (opt-in, all off by default)

Each flag adds a deterministic downshift or upshift on top of the base rules. All shifts are summed
and clamped into `[floor, ceiling]`; the final level is `base + upshift − downshift`.

| Flag | Default | Trigger | Effect |
|------|---------|---------|--------|
| `downshiftOnNoTools` | `false` | continuation with no tool results (plain chat) | −1 |
| `aggressiveReadOnlyDownshift` | `false` | read-only with ≤ 2 tools and small output (simple lookup) | −`downshiftSteps` extra |
| `downshiftOnEmptyOutput` | `false` | any tool result with empty output | −1 |
| `upshiftOnMultipleTools` | `false` | ≥ 3 tool results in one turn | +1 |
| `upshiftOnMutatingSequence` | `false` | ≥ 2 mutating tool results in one turn | +1 |
| `upshiftOnLargeOutput` | `false` | read-only output ≥ `readOnlyThreshold` | +1 |
| `upshiftOnConsecutiveFailures` | `0` (off) | N consecutive failed turns | +1 |
| `downshiftOnConsecutiveSuccesses` | `0` (off) | N consecutive successful turns | −1 |

`holdOnMutating: false` also downshifts on mutating turns instead of holding at base.

Defaults keep the original v0.1.0 behavior; enabling the flags makes the router react to more
situations. A worked comparison is in `.dev/demo-routing.mjs` (see [Testing](#testing)).

## Config

`$PI_CODING_AGENT_DIR/pi-thinking-shift.json` (default `~/.pi/agent/pi-thinking-shift.json`).
Missing or invalid files fall back to defaults; a broken file never stops pi from starting.

```json
{
  "minLevel": "off",
  "maxLevel": "max",
  "directLevel": "low",
  "downshiftContinuations": true,
  "downshiftSteps": 1,
  "upshiftOnFailure": false,
  "upshiftSteps": 1,
  "readOnlyThreshold": 32768,
  "holdOnMutating": true,
  "downshiftOnNoTools": false,
  "aggressiveReadOnlyDownshift": false,
  "downshiftOnEmptyOutput": false,
  "upshiftOnMultipleTools": false,
  "upshiftOnMutatingSequence": false,
  "upshiftOnLargeOutput": false,
  "upshiftOnConsecutiveFailures": 0,
  "downshiftOnConsecutiveSuccesses": 0,
  "showStatus": true,
  "autoActivate": true,
  "followModelSwitch": true
}
```

| Key | Default | Meaning |
|-----|---------|---------|
| `minLevel` | `"off"` | Floor for automatic adjustments. Effective floor is the higher of this and `"minimal"` when `base > off`. |
| `maxLevel` | `"max"` | Ceiling for automatic adjustments. |
| `directLevel` | `"low"` | Level for compaction / extension calls, clamped into [floor, ceiling]. |
| `downshiftContinuations` | `true` | Step down after read-only tool results. |
| `downshiftSteps` | `1` | How many levels a read-only downshift moves. |
| `upshiftOnFailure` | `false` | Step up after a stack trace or non-zero bash exit. |
| `upshiftSteps` | `1` | How many levels a failure upshift moves. |
| `readOnlyThreshold` | `32768` | Bytes above which read-only output counts as "large" (held, not downshifted). |
| `holdOnMutating` | `true` | Hold at base when mutating tools ran. `false` downshifts instead. |
| `downshiftOnNoTools` | `false` | Downshift when no tools ran in the previous turn. |
| `aggressiveReadOnlyDownshift` | `false` | Extra downshift for 1–2 small read-only tools. |
| `downshiftOnEmptyOutput` | `false` | Downshift when a tool returned empty output. |
| `upshiftOnMultipleTools` | `false` | Upshift when ≥ 3 tools ran in one turn. |
| `upshiftOnMutatingSequence` | `false` | Upshift when ≥ 2 mutating tools ran in one turn. |
| `upshiftOnLargeOutput` | `false` | Upshift when read-only output exceeds `readOnlyThreshold`. |
| `upshiftOnConsecutiveFailures` | `0` | Upshift after N consecutive failed turns (`0` disables). |
| `downshiftOnConsecutiveSuccesses` | `0` | Downshift after N consecutive successful turns (`0` disables). |
| `showStatus` | `true` | Show the last routing decision in the status line. |
| `autoActivate` | `true` | Write `defaultProvider`/`defaultModel` when `defaultModel` is unset. |
| `defaultToEffort` | `false` | Overwrite `defaultProvider`/`defaultModel` with `auto/effort` on every session start, so all new sessions begin with thinking-level routing. |
| `followModelSwitch` | `true` | Treat a physical model picked in `/model` as the routing target. |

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

To have every new session start with `auto/effort` automatically, set
`"defaultToEffort": true` in `~/.pi/agent/pi-thinking-shift.json`. The extension will
overwrite `defaultProvider`/`defaultModel` on each session start. If you later pick a
physical model in `/model`, `followModelSwitch` keeps it as the routing target.

The package declares its extension entry as `./pi-thinking-shift/index.ts`, so Pi shows the
extension as `pi-thinking-shift` in the startup header (not as a bare folder name).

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

`probe` prints the config path, level bounds, step sizes, threshold, `holdOnMutating`, and the
state of every adaptive flag.

## Testing

```bash
npm run typecheck   # tsc --noEmit
npm test            # vitest --run (85 tests)
```

Routing demo — compares the default config with all adaptive flags enabled:

```bash
npx esbuild pi-thinking-shift/rules.ts --bundle --format=esm \
  --outfile=.dev/out/demo.mjs --log-level=error
node .dev/demo-routing.mjs
```

## File layout

```
F:\pi-thinking-shift\
  package.json
  tsconfig.json
  pi-thinking-shift/
    index.ts      # extension: virtual model, model pick, status
    rules.ts      # pure functions: resolveLevel, computeSignals, continuationKind, bashExitCode
    config.ts     # load/normalize config
  .dev/
    test/
      rules.test.ts
      config.test.ts
    demo-routing.mjs   # before/after routing comparison
    DESIGN.md          # specification
    adr/               # architecture decision records
    scratch/           # session logs (agent-facing, gitignored)
  README.md       # this file
  CHANGELOG.md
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

Last updated: 2026-12-17, v0.2.0
