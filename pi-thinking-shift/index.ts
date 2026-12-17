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

import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import {
	clampLevel,
	computeSignals,
	ContextSignals,
	Level,
	isLevel,
	resolveLevel,
	snapToSupported,
	toolResultsSinceLastUser,
} from "./rules.ts";
import { agentDir, loadConfig, type Config } from "./config.ts";

const PROVIDER = "auto";
const MODEL_ID = "effort";
const STATUS_KEY = "thinking-shift";
const SETTINGS_FILE = "settings.json";

interface RouterState {
	requests: number;
	lastLevel: Level;
	consecutiveFailures: number;
	consecutiveSuccesses: number;
}

interface Runtime {
	config: Config;
	loaded: ReturnType<typeof loadConfig>;
	/** Physical model the user picked in `/model`; overrides "the model that answered last". */
	pinned?: Model<Api>;
	lastError?: string;
}

const runtime: Runtime = {
	config: loadConfig().config,
	loaded: loadConfig(),
};

function reload(): void {
	runtime.loaded = loadConfig();
	runtime.config = runtime.loaded.config;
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
const SELECTABLE_LEVELS: readonly Level[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Thinking levels the physical model actually supports, filtered to known levels. */
function supportedLevels(model: Model<Api>): Level[] {
	if (!model.reasoning) return ["off"];
	const map = (model as { thinkingLevelMap?: Record<string, string | null | undefined> }).thinkingLevelMap;
	const levels = SELECTABLE_LEVELS.filter((level) => {
		const mapped = map?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
	return levels.length > 0 ? levels : ["off"];
}

/** Snap the resolved level to the closest level the model supports. */
function toThinkingLevel(level: Level, model: Model<Api>): ModelThinkingLevel {
	return snapToSupported(level, supportedLevels(model)) as ModelThinkingLevel;
}

/** Status line: `think <level> (<source>) → <model>`; with base when different. */
function showStatus(ctx: ExtensionContext, level: Level, base: Level, source: string, model: Model<Api> | undefined): void {
	const config = runtime.config;
	if (!config.showStatus) return;
	const detail = level === base ? source : `base ${base}, ${source}`;
	try {
		ctx.ui.setStatus(STATUS_KEY, `think ${level} (${detail}) → ${model?.id ?? "?"}`);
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
				writeFileSync(temp, JSON.stringify(settings));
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
			writeFileSync(temp, JSON.stringify(settings));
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
			const model = pickModel(request, ctx);
			const base = isLevel(request.thinkingLevel) ? request.thinkingLevel : "medium";

			// No model available to route to.
			if (!model) {
				showStatus(ctx, "off", base, "no-thinking", {} as Model<Api>);
				return { model: {} as Model<Api>, thinkingLevel: "off", state: request.state };
			}

			// Model without thinking: off for every request.
			if (!model.reasoning) {
				showStatus(ctx, "off", base, "no-thinking", model);
				return { model, thinkingLevel: "off", state: request.state };
			}

			try {
				const prev = request.state as RouterState | undefined;
				const prevFailures = prev?.consecutiveFailures ?? 0;
				const prevSuccesses = prev?.consecutiveSuccesses ?? 0;

				// Update consecutive failure/success counters from the previous turn.
				const consecutiveFailures = request.failed ? prevFailures + 1 : 0;
				const consecutiveSuccesses = request.failed ? 0 : prevSuccesses + 1;

				const results = toolResultsSinceLastUser(request.messages);
				const signals: ContextSignals = computeSignals(
					results,
					consecutiveFailures,
					consecutiveSuccesses,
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
				}, signals);

				const state: RouterState = {
					requests: (prev?.requests ?? 0) + 1,
					lastLevel: level,
					consecutiveFailures,
					consecutiveSuccesses,
				};

				showStatus(ctx, level, base, source, model);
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
					runtime.lastError ? `last error: ${runtime.lastError}` : "",
				].filter(Boolean);
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			const { config, loaded } = runtime;
			const lines = [
				`config: ${loaded.path}${loaded.exists ? "" : " (missing, using defaults)"}${loaded.error ? ` — ${loaded.error}` : ""}`,
				`levels: ${config.minLevel} … ${config.maxLevel}, direct ${config.directLevel}`,
				`downshift ${config.downshiftContinuations ? "on" : "off"} (${config.downshiftSteps}x), upshift ${
					config.upshiftOnFailure ? "on" : "off"
				} (${config.upshiftSteps}x)`,
				`readOnlyThreshold ${config.readOnlyThreshold} B, holdOnMutating ${config.holdOnMutating}, defaultToEffort ${config.defaultToEffort}`,
				`adaptive: noTools ${config.downshiftOnNoTools ? "on" : "off"}, aggressiveRO ${config.aggressiveReadOnlyDownshift ? "on" : "off"}, emptyOut ${config.downshiftOnEmptyOutput ? "on" : "off"}, multiTools ${config.upshiftOnMultipleTools ? "on" : "off"}, mutSeq ${config.upshiftOnMutatingSequence ? "on" : "off"}, largeOut ${config.upshiftOnLargeOutput ? "on" : "off"}, consFail ${config.upshiftOnConsecutiveFailures || "off"}, consSucc ${config.downshiftOnConsecutiveSuccesses || "off"}`,
				`autoActivate ${config.autoActivate ? "on" : "off"}, followModelSwitch ${config.followModelSwitch ? "on" : "off"}`,
				runtime.lastError ? `last error: ${runtime.lastError}` : "",
			].filter(Boolean);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.on("session_start", (_event: unknown, ctx: ExtensionContext) => {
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
		ctx.ui.notify(
			`pi-thinking-shift: inactive — select "Auto (thinking level)" to enable per-request thinking levels.`,
			"info",
		);
	});

	pi.on("session_shutdown", async () => {
		// Nothing to dispose (no local model, no network).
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
	});
}
