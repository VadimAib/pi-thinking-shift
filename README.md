# pi-thinking-shift

Deterministic per-request thinking-level routing for Pi. The user selects a base level; the
extension adjusts it per request with fixed rules. No model, no network, no download.

Status: implemented (v0.3.1). Specification: see `.dev/DESIGN.md` (development document, not published).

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
| `respectManualSelection` | `false` | Hold at `base` on `continuation` when the user changed the level manually since the last dispatch. |
| `holdOnLightReadOnly` | `false` | Hold at `base` on read-only continuations that only used cheap view commands (`ls`/`grep`/`find`/`glob`/`cat` or read-only `bash`); heavy reading (`read`/`web_fetch`) still downshifts. |

## Status line

`think <level> (<source>) → <model>`; when `level !== base`:
`think <level> (base <base>, <source>) → <model>`.

Sources: `base`, `downshift`, `held`, `upshift`, `retry`, `direct`, `off`, `no-thinking`. When the level changed more than once within a turn, the turn range is appended: `think <level> (base <base>, <source>) <min>…<max> → <model>`.

The status line is written to the footer on every `route()` call (controlled by `showStatus`). Because the model itself is always named "Auto (thinking level)", the status line — and `/thinking-shift status` below — is the place to see which exact level is in effect right now.

### Real-time thinking level (any model)

The extension also writes `thinking: <level>` to the footer on every session start and whenever the user changes the level (`/thinking`, Shift+Tab) or switches models (`/model`). This works with **any** model — not only `auto/effort` — so the current thinking level is always visible in real time under the input field, no matter which model is active.

The base level is written to a separate footer key (`thinking-base`), so it does not conflict with the detailed `route()` status (`think <level> (source) → <model>`) that appears when `auto/effort` is active — both can be visible at once.

If the current model does not support reasoning at all (`reasoning: false`), the footer shows `thinking: off (model has no reasoning)` instead of the user's base level, so you are not misled into thinking a level is active when the model ignores it. If no model is chosen yet, only the base level is shown.

The `/thinking-shift status` command also prints an `effective:` line showing the level actually in effect right now, taking the model's `reasoning` capability into account:

```
base: high
effective: off (model has no reasoning)
```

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

## Architecture note — how Pi applies thinking levels

Pi applies a thinking level to a model **at the start of each agent turn**, inside `prepareRequest`
(`pi-coding-agent/dist/core/agent-session.js`, `_installAgentRequestProjection`). The flow is:

1. Pi reads `agent.state.thinkingLevel` (the value you set with `/thinking` or shift+tab).
2. It calls the virtual model's `route()` with that level as `base` and a `reason`
   (`user`, `continuation`, `retry`, `direct`).
3. The extension resolves an effective level and returns it together with a physical model.
4. Pi clamps the level to the model's capabilities and streams the response.

Because the level is fixed at the **start of the turn**, two consequences follow:

- **Automatic per-request routing works.** On every `continuation` step (after tool results), Pi calls
  `route()` again, so the extension can raise or lower the level based on read-only / mutating /
  failed evidence. This is what `pi-thinking-shift` does.
- **Manual `/thinking` does not apply mid-turn.** If you change the level while an agent run is active,
  the new level takes effect only on the **next user request** that starts a new turn. The current
  stream keeps the level selected when that turn began. This is a property of Pi's core, not a bug
  in the extension.

### Known limitations

| Limitation | Explanation | Workaround |
|---|---|---|
| Manual level change does not affect the active turn | Pi fixes the level at turn start; `/thinking` updates session state but the current stream is already committed. | Wait for the turn to end, then send the next message. |
| Extension can override manual base on `continuation` | Read-only results downshift to `base − 1` even if you manually picked `high`. | Set `"downshiftContinuations": false` to keep `base` on continuations. |
| No classifier | Decisions are based on tool names and output size, not on prompt semantics. | Use adaptive flags to add more triggers, or accept deterministic rule-based routing. |
| Persistence across Pi restarts | Router state (`requests`, `consecutiveFailures`, …) is stored in the session JSONL via `pi.virtual-model-state`; it survives restarts but appends one record per `route()` call where state changed. | None needed; records are small (~200 bytes) and share the session file. |

## Commands

`thinking-shift` — status, reload, probe:

```
pi> /thinking-shift status
pi> /thinking-shift reload
pi> /thinking-shift probe
```

`status` prints the config path, level bounds, step sizes, adaptive flags, and the live routing
state: `base` (the level you selected with `/thinking` or shift+tab) and `last route: think
<level> (source) → <model>` — the level that was used on the most recent dispatch, plus the
per-turn range when it changed more than once. Use this to see which exact thinking level is in
effect right now.

`probe` prints the config path, level bounds, step sizes, threshold, `holdOnMutating`, the state
of every adaptive flag, and a simulation of the next `user` and `continuation` dispatch based on
recent session messages (`probe: next user → <base>; next continuation → <level> (<source>)`).

## Testing

```bash
npm run typecheck   # tsc --noEmit
npm test            # vitest --run (116 tests)
```

Routing demo — compares the default config with all adaptive flags enabled:

```bash
npx esbuild pi-thinking-shift/rules.ts --bundle --format=esm \
  --outfile=.dev/out/demo.mjs --log-level=error
node .dev/demo-routing.mjs
```

## Proposed improvements (implemented in v0.3.0)

All eight ideas from `.dev/DESIGN.md` §14 are implemented in this version:

| # | Area | Implemented in v0.3.0 |
|---|------|-----------------------|
| 1 | Routing | `respectManualSelection` config flag (default `false`). |
| 2 | Routing | `holdOnLightReadOnly` config flag (default `false`) — cheap view commands hold at `base`. |
| 3 | State | `route()` only emits `state` when `lastLevel`, `consecutiveFailures`, `consecutiveSuccesses` or the per-turn range change. |
| 4 | Commands | `thinking-shift probe` simulates the next `user` and `continuation` dispatch. |
| 5 | Config | Hot-reload of `pi-thinking-shift.json` on mtime change in `route()`. |
| 6 | Integration | `turn_end` subscription records failures and updates counters without a `retry`. |
| 7 | Tests | `.dev/test/route.test.ts` integration tests for `route()`. |
| 8 | UX | Per-turn level range (`turnMin`…`turnMax`) in the status line. |

## Proposed improvements (implemented in v0.3.1)

| # | Area | Implemented in v0.3.1 |
|---|------|-----------------------|
| 9 | UX | `/thinking-shift status` prints the live routing state (`base` + `last route: think <level> (source) → <model>`), so the exact thinking level in effect is visible instead of only the "Auto (thinking level)" model name. |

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

Last updated: 2026-12-17, v0.2.1
