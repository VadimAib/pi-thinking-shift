# Open tasks / change log

## Done

- [x] Remove the startup "pi-thinking-shift: inactive — select "Auto (thinking level)" to enable per-request thinking levels." notification.
  - File: `pi-thinking-shift/index.ts` (`session_start` handler)
  - Reason: the extension now activates and routes automatically (`autoActivate` / `defaultToEffort` set the default model out of the box), so the "inactive" hint is extra noise on every session start.
  - Verified: `npx tsc --noEmit` passes; no remaining references to the removed string.

## Open

- (none)
