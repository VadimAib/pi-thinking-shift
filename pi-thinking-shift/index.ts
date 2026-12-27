/**
 * pi-thinking-shift — deterministic per-request thinking-level routing for Pi.
 *
 * Registers the virtual model `auto/effort`. Every request made with it is routed
 * to a physical model with a thinking level chosen by fixed rules (no classifier,
 * no model, no network):
 *
 * - `user` / `retry` → the user's base level
 * - `continuation` read-only, small output → one step below base
 * - `continuation` read-only, large output / mutating / failed / unknown → base
 * - `direct` → configured `directLevel`
 * - `off` is absolute: nothing raises it
 *
 * The base is changed with shift+tab or `/thinking`. Picking a physical model in
 * `/model` pins it as the routing target (`followModelSwitch`).
 *
 * Usage: pi -e . --model auto/effort
 */

import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRouteRequest, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import {
	clampLevel,
	computeSignals,
	ContextSignals,
	LEVELS,
	Level,
	isLevel,
	levelIndex,
	resolveLevel,
	snapToSupported,
	supportedLevels,
	toolResultsSinceLastUser,
	ToolMessage,
	type RouteInput,
} from "./rules.ts";
import { agentDir, configPath, loadConfig, type Config } from "./config.ts";

const PROVIDER = "auto";
const MODEL_ID = "effort";
const STATUS_KEY = "thinking-shift";
/** Footer key for the base thinking level shown in real time, separate from
 * the detailed `route()` status (`think <level> (source) → <model>`) which
 * also writes to `STATUS_KEY` when the virtual model `auto/effort` is active. */
const BASE_STATUS_KEY = "thinking-base";
const SETTINGS_FILE = "settings.json";

/**
 * Show the current (base) thinking level in the footer, in real time.
 * If the current model does not support reasoning at all, report `off`
 * instead of the user's base level, so the user is not misled into
 * thinking a level is active when the model ignores it.
 *
 * Only writes when the displayed text actually changes, to avoid
 * spamming the footer on every session start / level switch.
 *
 * Exported for testing.
 */
export function showBaseThinkingLevel(runtime: Runtime, ctx: ExtensionContext): void {
	const level = isLevel(ctx.thinkingLevel) ? ctx.thinkingLevel : "medium";
	const model = ctx.model;
	let text: string;
	if (!model) {
		// Model not yet chosen (early in session_start). Show the base level
		// without claiming anything about the model's capabilities.
		text = `thinking: ${level}`;
	} else if (model.reasoning !== true) {
		text = `thinking: off (model has no reasoning)`;
	} else {
		text = `thinking: ${level}`;
	}
	if (text === runtime.lastShownStatus) return;
	runtime.lastShownStatus = text;
	try {
		ctx.ui.setStatus(BASE_STATUS_KEY, text);
	} catch {
		// Status output is best effort.
	}
}

interface RouterState {
	requests: number;
	lastLevel: Level;
	consecutiveFailures: number;
	consecutiveSuccesses: number;
	/** Min and max level dispatched within the current turn (reset on `reason: "user"`). */
	turnMin: Level;
	turnMax: Level;
}

/**
 * A new `RouterState` object (and therefore a `pi.virtual-model-state` entry in
 * the session) is only emitted when one of these key fields actually changed:
 * `lastLevel`, `consecutiveFailures`, `consecutiveSuccesses`, `turnMin`, `turnMax`.
 * PI compares `route.state !== state` by reference, so returning the same object
 * skips the append. Everything else — including `requests` — can change without
 * forcing a write; `requests` is only bumped when a new object is emitted.
 */

export interface Runtime {
	config: Config;
	loaded: ReturnType<typeof loadConfig>;
	/** Physical model the user picked in `/model`; overrides "the model that answered last". */
	pinned?: Model<Api>;
	lastError?: string;
	/**
	 * Outcome of the most recent turn, observed via `turn_end`. Used to update the consecutive
	 * failure/success counters even when no `retry` request follows, so a failed turn that ends
	 * without retry is not mistaken for a success on the next request.
	 */
	lastTurnFailed: boolean;
	/** Last observed mtime of `pi-thinking-shift.json`, for hot-reload in `route()`. */
	configMtime: number | undefined;
	/** Last text written to the footer status key, to avoid duplicate writes. */
	lastShownStatus: string | undefined;
	/** Last resolved routing decision, shown by `/thinking-shift status` so the user can see
	 * which level is in effect right now (not only the "Auto" model name). */
	lastRoute?: {
		level: Level;
		base: Level;
		source: string;
		model?: string;
		turnMin?: Level;
		turnMax?: Level;
	};
}

export const runtime: Runtime = {
	config: loadConfig().config,
	loaded: loadConfig(),
	lastTurnFailed: false,
	configMtime: undefined,
	lastShownStatus: undefined,
};

function reload(): void {
	runtime.loaded = loadConfig();
	runtime.config = runtime.loaded.config;
	try {
		runtime.configMtime = statSync(configPath()).mtimeMs;
	} catch {
		runtime.configMtime = undefined;
	}
	// Config changed: force a status refresh on the next session_start / model switch.
	runtime.lastShownStatus = undefined;
}

/** Whether a catalog entry is a real model rather than a virtual one. */
function isPhysical(model: Model<Api>): boolean {
	return (
		model.api !== "pi-virtual" &&
		(model as { type?: string }).type !== "image" &&
		(model as { type?: string }).type !== "classifier"
	);
}

/** Levels the virtual model advertises for selection. */
const SELECTABLE_LEVELS: readonly Level[] = LEVELS;

/** Snap the resolved level to the closest level the model supports. */
function toThinkingLevel(level: Level, model: Model<Api>): ModelThinkingLevel {
	return snapToSupported(level, supportedLevels(model)) as ModelThinkingLevel;
}

/** Status line: `think <level> (<source>) → <model>`; with base when different.
 * When the level changed more than once within the turn, append the turn range. */
function showStatus(
	ctx: ExtensionContext,
	level: Level,
	base: Level,
	source: string,
	model: Model<Api> | undefined,
	turnMin?: Level,
	turnMax?: Level,
): void {
	const config = runtime.config;
	// Always record the last decision so `/thinking-shift status` can report the level
	// that is in effect right now, even when the footer status line is disabled.
	runtime.lastRoute = { level, base, source, model: model?.id, turnMin, turnMax };
	if (!config.showStatus) return;
	const detail = level === base ? source : `base ${base}, ${source}`;
	const range = turnMin !== undefined && turnMax !== undefined && turnMin !== turnMax ? ` ${turnMin}…${turnMax}` : "";
	try {
		ctx.ui.setStatus(STATUS_KEY, `think ${level} (${detail}${range}) → ${model?.id ?? "?"}`);
	} catch {
		// Status output is best effort.
	}
}

/** Read `settings.json` without throwing. */
function readSettings(): Record<string, unknown> | undefined {
	const path = join(agentDir(), SETTINGS_FILE);
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return {};
	}
	try {
		const parsed = JSON.parse(text);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		return parsed as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

/**
 * Physical model to route to: the pinned choice, else the one that answered last,
 * else the user's configured default, else the first available reasoning model.
 */
function pickModel(request: ModelRouteRequest<RouterState>, ctx: ExtensionContext): Model<Api> | undefined {
	const pinned = runtime.pinned;
	if (pinned) {
		if (ctx.modelRegistry.find(pinned.provider, pinned.id)) return pinned;
		runtime.pinned = undefined;
	}
	const previous = request.previous?.model ?? request.failed?.model;
	if (previous && isPhysical(previous)) return previous;
	const available = ctx.modelRegistry.getAvailable();
	const settings = readSettings();
	const provider = typeof settings?.defaultProvider === "string" ? settings.defaultProvider : undefined;
	const id = typeof settings?.defaultModel === "string" ? settings.defaultModel : undefined;
	if (provider && id) {
		// Only use the configured default when it has credentials.
		const model = available.find((candidate) => candidate.provider === provider && candidate.id === id);
		if (model && isPhysical(model)) return model;
	}
	const candidates = [...available, ...ctx.modelRegistry.getAll()].filter(isPhysical);
	return candidates.find((model) => model.reasoning) ?? candidates[0];
}

export default function (pi: ExtensionAPI) {
	reload();

	/**
	 * Make the extension work out of the box: if `settings.json` has no
	 * `defaultModel`, point new sessions at the virtual model. When
	 * `defaultToEffort` is enabled, overwrite any existing default with
	 * `auto/effort` so every new session starts with thinking-level routing.
	 */
	function ensureDefaultModel(enabled: boolean): "written" | "present" | "skipped" | "overridden" {
		if (!enabled) return "skipped";
		const path = join(agentDir(), SETTINGS_FILE);
		const hasDefault = (settings: Record<string, unknown>): boolean =>
			typeof settings.defaultModel === "string" && settings.defaultModel.trim() !== "";

		const settings = readSettings();
		if (!settings) return "skipped";

		// Force auto/effort as the default on every session start.
		if (runtime.config.defaultToEffort &&
			(typeof settings.defaultProvider !== "string" || settings.defaultProvider !== PROVIDER ||
				typeof settings.defaultModel !== "string" || settings.defaultModel !== MODEL_ID)) {
			settings.defaultProvider = PROVIDER;
			settings.defaultModel = MODEL_ID;
			const temp = `${path}.${process.pid}.tmp`;
			try {
				writeFileSync(temp, JSON.stringify(settings, null, 2));
				const current = readSettings();
				if (current && typeof current.defaultModel === "string" &&
					current.defaultModel === MODEL_ID &&
					typeof current.defaultProvider === "string" &&
					current.defaultProvider === PROVIDER) {
					try { unlinkSync(temp); } catch { /* best effort */ }
					return "overridden";
				}
				renameSync(temp, path);
				return "overridden";
			} catch {
				try { unlinkSync(temp); } catch { /* best effort */ }
				return "skipped";
			}
		}

		if (hasDefault(settings)) return "present";
		settings.defaultProvider = PROVIDER;
		settings.defaultModel = MODEL_ID;
		const temp = `${path}.${process.pid}.tmp`;
		try {
			writeFileSync(temp, JSON.stringify(settings, null, 2));
			const current = readSettings();
			if (current && hasDefault(current)) {
				try {
					unlinkSync(temp);
				} catch {
					// Best effort.
				}
				return "present";
			}
			renameSync(temp, path);
			return "written";
		} catch {
			try {
				unlinkSync(temp);
			} catch {
				// Best effort.
			}
			return "skipped";
		}
	}

	pi.registerVirtualModel<RouterState>({
		provider: PROVIDER,
		id: MODEL_ID,
		name: "Auto (thinking level)",
		thinkingLevels: SELECTABLE_LEVELS,
		route(request: ModelRouteRequest<RouterState>, ctx: ExtensionContext) {
			// Hot-reload config when pi-thinking-shift.json changes on disk, without requiring
			// `/thinking-shift reload`. Only re-emit state when the file's mtime actually changed.
			const path = configPath();
			let mtime: number | undefined;
			try {
				mtime = statSync(path).mtimeMs;
			} catch {
				mtime = undefined;
			}
			if (mtime !== undefined && mtime !== runtime.configMtime) {
				runtime.configMtime = mtime;
				reload();
			}

			const model = pickModel(request, ctx);
			const base = isLevel(request.thinkingLevel) ? request.thinkingLevel : "medium";

			// No model available to route to.
			if (!model) {
				runtime.lastError = undefined;
				showStatus(ctx, "off", base, "no-thinking", {} as Model<Api>);
				return { model: {} as Model<Api>, thinkingLevel: "off", state: request.state };
			}

			// Model without thinking: off for every request.
			if (!model.reasoning) {
				runtime.lastError = undefined;
				showStatus(ctx, "off", base, "no-thinking", model);
				return { model, thinkingLevel: "off", state: request.state };
			}

			// Master switch: dispatch the user's base level unchanged.
			if (!runtime.config.enabled) {
				runtime.lastError = undefined;
				showStatus(ctx, base, base, "base", model);
				return { model, thinkingLevel: toThinkingLevel(base, model), state: request.state };
			}

			try {
				runtime.lastError = undefined;
				const prev = request.state as RouterState | undefined;
				const prevFailures = prev?.consecutiveFailures ?? 0;
				const prevSuccesses = prev?.consecutiveSuccesses ?? 0;

				// Update consecutive failure/success counters from the previous turn.
				// A failed turn that ends without a retry is observed via `turn_end`
				// (runtime.lastTurnFailed) so it is not mistaken for a success here.
				const wasFailed = request.failed || runtime.lastTurnFailed;
				if (wasFailed) runtime.lastTurnFailed = false;
				const consecutiveFailures = wasFailed ? prevFailures + 1 : 0;
				const consecutiveSuccesses = wasFailed ? 0 : prevSuccesses + 1;

				// respectManualSelection: if the user changed the level manually since the
				// last dispatch, hold at base instead of auto downshift/upshift on continuation.
				if (
					runtime.config.respectManualSelection &&
					request.reason === "continuation" &&
					prev &&
					prev.lastLevel !== base
				) {
					// Hold at base: the turn range collapses to the held level.
					const turnMin = base;
					const turnMax = base;
					const stateChanged =
						base !== prev.lastLevel ||
						consecutiveFailures !== prevFailures ||
						consecutiveSuccesses !== prevSuccesses ||
						turnMin !== (prev?.turnMin ?? base) ||
						turnMax !== (prev?.turnMax ?? base);
					const state: RouterState | undefined = stateChanged
						? {
							requests: (prev?.requests ?? 0) + 1,
							lastLevel: base,
							consecutiveFailures,
							consecutiveSuccesses,
							turnMin,
							turnMax,
						}
						: (prev as RouterState | undefined);
					showStatus(ctx, base, base, "held", model, turnMin, turnMax);
					return {
						model,
						thinkingLevel: toThinkingLevel(base, model),
						state,
					};
				}

				const results = toolResultsSinceLastUser(request.messages);
				const signals: ContextSignals = computeSignals(
					results,
					consecutiveFailures,
					consecutiveSuccesses,
					{ bashReadOnlyPatterns: new Set(runtime.config.bashReadOnlyPatterns) },
				);

				const { level, source } = resolveLevel(request, {
					minLevel: runtime.config.minLevel,
					maxLevel: runtime.config.maxLevel,
					directLevel: runtime.config.directLevel,
					downshiftContinuations: runtime.config.downshiftContinuations,
					downshiftSteps: runtime.config.downshiftSteps,
					upshiftOnFailure: runtime.config.upshiftOnFailure,
					upshiftSteps: runtime.config.upshiftSteps,
					readOnlyThreshold: runtime.config.readOnlyThreshold,
					holdOnMutating: runtime.config.holdOnMutating,
					downshiftOnNoTools: runtime.config.downshiftOnNoTools,
					aggressiveReadOnlyDownshift: runtime.config.aggressiveReadOnlyDownshift,
					downshiftOnEmptyOutput: runtime.config.downshiftOnEmptyOutput,
					upshiftOnMultipleTools: runtime.config.upshiftOnMultipleTools,
					upshiftOnMutatingSequence: runtime.config.upshiftOnMutatingSequence,
					upshiftOnLargeOutput: runtime.config.upshiftOnLargeOutput,
					upshiftOnConsecutiveFailures: runtime.config.upshiftOnConsecutiveFailures,
					downshiftOnConsecutiveSuccesses: runtime.config.downshiftOnConsecutiveSuccesses,
					bashReadOnlyPatterns: runtime.config.bashReadOnlyPatterns,
					holdOnLightReadOnly: runtime.config.holdOnLightReadOnly,
				}, signals);

				// Per-turn level range: reset on a fresh user turn, otherwise track min/max.
				const isUserTurn = request.reason === "user";
				const prevTurnMin = prev?.turnMin ?? level;
				const prevTurnMax = prev?.turnMax ?? level;
				const levelIdx = levelIndex(level);
				const turnMin = isUserTurn ? level : (levelIdx < levelIndex(prevTurnMin) ? level : prevTurnMin);
				const turnMax = isUserTurn ? level : (levelIdx > levelIndex(prevTurnMax) ? level : prevTurnMax);

				// Emit a new state object only when a key field actually changed.
				// PI compares `route.state !== state` by reference, so returning the
				// same object skips the `pi.virtual-model-state` append on this call.
				// `requests` is not a key field and is only bumped on re-emit.
				const stateChanged =
					level !== (prev?.lastLevel ?? base) ||
					consecutiveFailures !== prevFailures ||
					consecutiveSuccesses !== prevSuccesses ||
					turnMin !== prevTurnMin ||
					turnMax !== prevTurnMax;

				const state: RouterState | undefined = stateChanged
					? {
						requests: (prev?.requests ?? 0) + 1,
						lastLevel: level,
						consecutiveFailures,
						consecutiveSuccesses,
						turnMin,
						turnMax,
					}
					: (prev as RouterState | undefined);

				showStatus(ctx, level, base, source, model, turnMin, turnMax);
				return {
					model,
					thinkingLevel: toThinkingLevel(level, model),
					state,
				};
			} catch (error) {
				runtime.lastError = error instanceof Error ? error.message : String(error);
				const level = clampLevel(base, runtime.config.minLevel, runtime.config.maxLevel, "medium");
				showStatus(ctx, level, base, "base", model);
				return {
					model,
					thinkingLevel: toThinkingLevel(level, model),
					state: request.state,
				};
			}
		},
	});

	pi.registerCommand("thinking-shift", {
		description: "Show or reload pi-thinking-shift status",
		getArgumentCompletions: (prefix: string) =>
			["status", "reload", "probe"]
				.filter((value) => value.startsWith(prefix.trim()))
				.map((value) => ({ value, label: value })),
		async handler(args: string, ctx: ExtensionContext) {
			const command = args.trim().split(/\s+/)[0] ?? "status";
			if (command === "reload") {
				reload();
				ctx.ui.notify(`pi-thinking-shift: reloaded ${runtime.loaded.path}`, "info");
				return;
			}
			if (command === "probe") {
				// Simulate the next `user` and `continuation` dispatch from recent session messages,
				// so the user can see which level the router would apply on the next turn.
				const base = isLevel(ctx.thinkingLevel) ? ctx.thinkingLevel : "medium";
				let contLevel = base;
				let contSource = "base";
				try {
					const entries = ctx.sessionManager.getEntries() as { type: string; message?: unknown }[];
					const recent: ToolMessage[] = entries
						.filter((e) => e.type === "message" && e.message)
						.map((e) => e.message as unknown as ToolMessage);
					let start = 0;
					for (let i = recent.length - 1; i >= 0; i--) {
						if (recent[i]?.role === "user") {
							start = i + 1;
							break;
						}
					}
					const contMessages = recent.slice(start);
					const contResults = toolResultsSinceLastUser(contMessages);
					const contSignals = computeSignals(contResults, 0, 0);
					const contInput: RouteInput = { thinkingLevel: base, reason: "continuation", messages: contMessages };
					const contCfg = {
						minLevel: runtime.config.minLevel,
						maxLevel: runtime.config.maxLevel,
						directLevel: runtime.config.directLevel,
						downshiftContinuations: runtime.config.downshiftContinuations,
						downshiftSteps: runtime.config.downshiftSteps,
						upshiftOnFailure: runtime.config.upshiftOnFailure,
						upshiftSteps: runtime.config.upshiftSteps,
						readOnlyThreshold: runtime.config.readOnlyThreshold,
						holdOnMutating: runtime.config.holdOnMutating,
						downshiftOnNoTools: runtime.config.downshiftOnNoTools,
						aggressiveReadOnlyDownshift: runtime.config.aggressiveReadOnlyDownshift,
						downshiftOnEmptyOutput: runtime.config.downshiftOnEmptyOutput,
						upshiftOnMultipleTools: runtime.config.upshiftOnMultipleTools,
						upshiftOnMutatingSequence: runtime.config.upshiftOnMutatingSequence,
						upshiftOnLargeOutput: runtime.config.upshiftOnLargeOutput,
						upshiftOnConsecutiveFailures: runtime.config.upshiftOnConsecutiveFailures,
						downshiftOnConsecutiveSuccesses: runtime.config.downshiftOnConsecutiveSuccesses,
						bashReadOnlyPatterns: runtime.config.bashReadOnlyPatterns,
						holdOnLightReadOnly: runtime.config.holdOnLightReadOnly,
					};
					const simulated = resolveLevel(contInput, contCfg, contSignals);
					contLevel = simulated.level;
					contSource = simulated.source;
				} catch {
					// Best effort: simulation failures do not break `probe`.
				}
				const lines = [
					`config: ${runtime.loaded.path}${runtime.loaded.exists ? "" : " (missing, using defaults)"}${
						runtime.loaded.error ? ` — ${runtime.loaded.error}` : ""
					}`,
					`levels: ${runtime.config.minLevel} … ${runtime.config.maxLevel}, direct ${runtime.config.directLevel}`,
					`downshift ${runtime.config.downshiftContinuations ? "on" : "off"} (${runtime.config.downshiftSteps}x), upshift ${
						runtime.config.upshiftOnFailure ? "on" : "off"
					} (${runtime.config.upshiftSteps}x)`,
					`readOnlyThreshold ${runtime.config.readOnlyThreshold} B, holdOnMutating ${runtime.config.holdOnMutating}, defaultToEffort ${runtime.config.defaultToEffort}`,
				`adaptive: noTools ${runtime.config.downshiftOnNoTools ? "on" : "off"}, aggressiveRO ${runtime.config.aggressiveReadOnlyDownshift ? "on" : "off"}, emptyOut ${runtime.config.downshiftOnEmptyOutput ? "on" : "off"}, multiTools ${runtime.config.upshiftOnMultipleTools ? "on" : "off"}, mutSeq ${runtime.config.upshiftOnMutatingSequence ? "on" : "off"}, largeOut ${runtime.config.upshiftOnLargeOutput ? "on" : "off"}, consFail ${runtime.config.upshiftOnConsecutiveFailures || "off"}, consSucc ${runtime.config.downshiftOnConsecutiveSuccesses || "off"}`,
					`probe: next user → ${base}; next continuation → ${contLevel} (${contSource})`,
					runtime.lastError ? `last error: ${runtime.lastError}` : "",
				].filter(Boolean);
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			const { config, loaded } = runtime;
			const base = isLevel(ctx.thinkingLevel) ? ctx.thinkingLevel : "medium";
			const modelChosen = ctx.model !== undefined;
			const modelSupportsThinking = ctx.model?.reasoning === true;
			const effective = modelSupportsThinking ? base : "off";
			const lines = [
				`config: ${loaded.path}${loaded.exists ? "" : " (missing, using defaults)"}${loaded.error ? ` — ${loaded.error}` : ""}`,
				`levels: ${config.minLevel} … ${config.maxLevel}, direct ${config.directLevel}`,
				`downshift ${config.downshiftContinuations ? "on" : "off"} (${config.downshiftSteps}x), upshift ${
					config.upshiftOnFailure ? "on" : "off"
				} (${config.upshiftSteps}x)`,
				`readOnlyThreshold ${config.readOnlyThreshold} B, holdOnMutating ${config.holdOnMutating}, defaultToEffort ${config.defaultToEffort}`,
				`adaptive: noTools ${config.downshiftOnNoTools ? "on" : "off"}, aggressiveRO ${config.aggressiveReadOnlyDownshift ? "on" : "off"}, emptyOut ${config.downshiftOnEmptyOutput ? "on" : "off"}, multiTools ${config.upshiftOnMultipleTools ? "on" : "off"}, mutSeq ${config.upshiftOnMutatingSequence ? "on" : "off"}, largeOut ${config.upshiftOnLargeOutput ? "on" : "off"}, consFail ${config.upshiftOnConsecutiveFailures || "off"}, consSucc ${config.downshiftOnConsecutiveSuccesses || "off"}`,
				`autoActivate ${config.autoActivate ? "on" : "off"}, followModelSwitch ${config.followModelSwitch ? "on" : "off"}`,
				// Live routing state: which level is in effect right now (not only the "Auto" model name).
				`base: ${base}`,
				modelChosen
					? `effective: ${effective}${modelSupportsThinking ? "" : " (model has no reasoning)"}`
					: "",
				runtime.lastRoute
					? `last route: think ${runtime.lastRoute.level} (${runtime.lastRoute.source}${runtime.lastRoute.base === runtime.lastRoute.level ? "" : ` base ${runtime.lastRoute.base}`})${runtime.lastRoute.turnMin !== undefined && runtime.lastRoute.turnMax !== undefined && runtime.lastRoute.turnMin !== runtime.lastRoute.turnMax ? ` ${runtime.lastRoute.turnMin}…${runtime.lastRoute.turnMax}` : ""} → ${runtime.lastRoute.model ?? "-"}`
					: "last route: (no requests yet)",
				runtime.pinned ? `pinned: ${runtime.pinned.provider}/${runtime.pinned.id}` : "",
				runtime.lastError ? `last error: ${runtime.lastError}` : "",
			].filter(Boolean);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	/** Show the current (base) thinking level in the footer, in real time.
	 * If the current model does not support reasoning at all, report `off`
	 * instead of the user's base level, so the user is not misled into
	 * thinking a level is active when the model ignores it.
	 *
	 * Only writes when the displayed text actually changes, to avoid
	 * spamming the footer on every session start / level switch. */

	pi.on("session_start", (_event: unknown, ctx: ExtensionContext) => {
		if (!runtime.config.enabled) return;
		showBaseThinkingLevel(runtime, ctx);
		const active = ctx.model?.provider === PROVIDER && ctx.model?.id === MODEL_ID;
		const activation = ensureDefaultModel(runtime.config.autoActivate);
		if (activation === "written" || activation === "overridden") {
			ctx.ui.notify(
				`pi-thinking-shift: default model set to ${PROVIDER}/${MODEL_ID}. ` +
					(active ? "Active." : `Restart pi or pick "Auto (thinking level)" to activate now.`),
				"info",
			);
			return;
		}
		if (active || !runtime.config.autoActivate) return;
	});

	/** Keep the footer in sync when the user changes the level (/thinking, Shift+Tab). */
	pi.on("thinking_level_select", async (_event: { level: string }, ctx: ExtensionContext) => {
		if (!runtime.config.enabled) return;
		showBaseThinkingLevel(runtime, ctx);
	});

	/**
	 * Observe the end of each turn so failures/successes are recorded even when no `retry`
	 * request follows. Updates `runtime.lastTurnFailed` (consumed by `route()` to keep the
	 * consecutive counters accurate) and `runtime.lastError` (shown in status/probe).
	 */
	pi.on("turn_end", (event: TurnEndEvent, _ctx: ExtensionContext) => {
		const { message, toolResults } = event;
		const assistant = message.role === "assistant" ? message : undefined;
		const failed =
			assistant?.stopReason === "error" ||
			!!assistant?.errorMessage ||
			toolResults.some((result) => result.isError === true);
		if (failed) {
			runtime.lastTurnFailed = true;
			runtime.lastError = assistant?.errorMessage ?? "turn failed";
		} else {
			runtime.lastTurnFailed = false;
			runtime.lastError = undefined;
		}
	});

	/**
	 * A physical model picked in `/model` is a routing target, not a way out of
	 * the extension. Without this, the session silently leaves the virtual model
	 * and per-request levels stop.
	 */
	pi.on("model_select", async (event: { model: Model<Api> }, ctx: ExtensionContext) => {
		if (!runtime.config.followModelSwitch) return;
		const chosen = event.model;
		if (chosen.provider === PROVIDER && chosen.id === MODEL_ID) return;
		if (!isPhysical(chosen)) return;
		runtime.pinned = chosen;
		const virtual = ctx.modelRegistry.find(PROVIDER, MODEL_ID);
		if (!virtual) {
			ctx.ui.notify(
				`pi-thinking-shift: routing to ${chosen.provider}/${chosen.id}, but ${PROVIDER}/${MODEL_ID} is not registered — per-request levels are off.`,
				"warning",
			);
			return;
		}
		if (!(await pi.setModel(virtual))) {
			ctx.ui.notify(
				`pi-thinking-shift: cannot return to ${PROVIDER}/${MODEL_ID} — per-request levels are off.`,
				"warning",
			);
			return;
		}
		ctx.ui.notify(
			chosen.reasoning
				? `pi-thinking-shift: routing to ${chosen.provider}/${chosen.id} with per-request levels.`
				: `pi-thinking-shift: routing to ${chosen.provider}/${chosen.id}; it has no thinking levels, so every request dispatches at off.`,
			"info",
		);
		// Footer reflects whether the newly chosen model supports reasoning at all.
		showBaseThinkingLevel(runtime, ctx);
	});
}
