/**
 * Pure thinking-level routing rules for pi-thinking-shift.
 *
 * No classifier, no model, no network. The rules are deterministic and computed
 * from the request reason, the tool results since the last user message, and
 * the user's selected base level.
 *
 * See DESIGN.md §4 for the rule table.
 */

import type { Api, Model } from "@earendil-works/pi-ai";

/** Every thinking level Pi knows, weakest first. */
export const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type Level = (typeof LEVELS)[number];

/** Tools that only read state. A successful call means the turn is still gathering context. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"ls",
	"grep",
	"find",
	"glob",
	"web_search",
	"web_fetch",
]);

/** Cheap, local view commands that are read-only but not "heavy reading" (`read` / `web_fetch`). */
export const LIGHT_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
	"ls",
	"grep",
	"find",
	"glob",
	"cat",
]);

/** Tools that change state. A successful call means real work is happening. */
export const MUTATING_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "bash", "patch"]);

/** Default threshold below which read-only output still counts as "gathering context". */
export const DEFAULT_READ_ONLY_THRESHOLD = 32 * 1024;

export function isLevel(value: unknown): value is Level {
	return typeof value === "string" && (LEVELS as readonly string[]).includes(value);
}

export function levelIndex(level: Level): number {
	return LEVELS.indexOf(level);
}

/** Move `level` by `steps` positions, never leaving `[min, max]`. */
export function stepLevel(level: Level, steps: number, min: Level, max: Level): Level {
	const low = levelIndex(min);
	const high = levelIndex(max);
	const target = Math.min(Math.max(levelIndex(level) + steps, low), high);
	return LEVELS[target] ?? min;
}

/**
 * Clamp a level into `[min, max]`. An unknown level falls back to `fallback`,
 * which is then clamped as well.
 */
export function clampLevel(level: unknown, min: Level, max: Level, fallback: Level): Level {
	const base = isLevel(level) ? level : fallback;
	const low = levelIndex(min);
	const high = levelIndex(max);
	const index = Math.min(Math.max(levelIndex(base), low), high);
	return LEVELS[index] ?? fallback;
}

/**
 * Snap a level to the closest level the model actually supports. Ties prefer the
 * lower level, so a model without `high` gets `medium` rather than `xhigh`.
 */
export function snapToSupported(level: Level, supported: readonly Level[]): Level {
	if (supported.length === 0) return level;
	if (supported.includes(level)) return level;
	const wanted = levelIndex(level);
	let best = supported[0] as Level;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const candidate of supported) {
		const distance = Math.abs(levelIndex(candidate) - wanted);
		if (distance < bestDistance || (distance === bestDistance && levelIndex(candidate) < levelIndex(best))) {
			best = candidate;
			bestDistance = distance;
		}
	}
	return best;
}

/**
 * Thinking levels the physical model actually supports, filtered to known levels.
 *
 * A model may claim `reasoning: true` while advertising no usable levels above
 * `off`. If only `"off"` survives the filter, treat it as non-thinking.
 */
export function supportedLevels(model: Model<Api>): Level[] {
	if (!model.reasoning) return ["off"];
	const map = (model as { thinkingLevelMap?: Record<string, string | null | undefined> }).thinkingLevelMap;
	const levels = LEVELS.filter((level) => {
		const mapped = map?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
	if (levels.every((level) => level === "off")) return ["off"];
	return levels;
}

/** A tool result the router looks at. Mirrors the fields of pi's `ToolResultMessage`. */
export interface ToolOutcome {
	toolName: string;
	isError: boolean;
	/** Approximate size of the tool output in bytes (text content). */
	outputBytes?: number;
	/** Whether the output contains a stack trace. */
	hasStackTrace?: boolean;
	/** Non-zero bash exit code parsed from the output text. Bash reports `isError: false`. */
	exitCode?: number;
	/** The shell command that produced this result (for `bash` tool results). */
	command?: string;
}

/** A message from the request transcript that the router can inspect. */
export interface ToolMessage {
	role: string;
	toolName?: string;
	isError?: boolean;
	content?: unknown;
	toolCallId?: string;
	command?: string;
}

export type ContinuationKind = "read-only" | "mutating" | "failed" | "unknown";

/** Approximate byte size of a tool result's text content (UTF-8). */
function estimateOutputBytes(content: unknown): number {
	if (typeof content === "string") return Buffer.byteLength(content, "utf8");
	if (!Array.isArray(content)) return 0;
	let total = 0;
	for (const block of content) {
		if (typeof block === "string") total += Buffer.byteLength(block, "utf8");
		else if (block && typeof block === "object" && "text" in block) {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string") total += Buffer.byteLength(text, "utf8");
		}
	}
	return total;
}

/** Whether the text contains a stack trace. */
function hasStackTraceText(text: string): boolean {
	return /\bat\s+\S+:\d+:\d+/m.test(text) || /stack trace/i.test(text) || /Traceback \(most recent/i.test(text);
}

/** Parse a non-zero bash exit code from output text, e.g. "exit code: 1\n". */
export function bashExitCode(text: string): number | undefined {
	const match = /^exit code: ([1-9]\d*)/m.exec(text);
	return match ? Number(match[1]) : undefined;
}

/**
 * Classify the tool results that arrived since the last user message.
 *
 * Order of precedence: failed > mutating > read-only > unknown.
 * A bash result with a non-zero exit code counts as failed even though
 * pi sets `isError: false` for bash.
 *
 * Bash is normally mutating, but commands matching `bashReadOnlyPatterns`
 * (e.g. `git status`, `ls`, `cat`) are treated as read-only.
 *
 * @param threshold - bytes above which read-only output is treated as "large"
 * (and therefore `unknown`, not `read-only`).
 * @param bashReadOnlyPatterns - command prefixes treated as read-only for `bash`.
 */
export function continuationKind(
	results: readonly ToolOutcome[],
	threshold: number = DEFAULT_READ_ONLY_THRESHOLD,
	bashReadOnlyPatterns: ReadonlySet<string> = new Set(),
): ContinuationKind {
	if (results.length === 0) return "unknown";
	if (results.some((result) => result.isError)) return "failed";
	if (results.some((result) => result.hasStackTrace)) return "failed";
	if (results.some((result) => result.exitCode !== undefined && result.exitCode !== 0)) return "failed";

	const isReadOnlyResult = (result: ToolOutcome): boolean => {
		if (READ_ONLY_TOOLS.has(result.toolName)) return true;
		if (result.toolName === "bash" && result.command && bashReadOnlyPatterns.size > 0) {
			const cmd = result.command.trim();
			for (const pattern of bashReadOnlyPatterns) {
				if (cmd.startsWith(pattern)) return true;
			}
		}
		return false;
	};

	if (results.some((result) => !isReadOnlyResult(result))) return "mutating";
	const allReadOnly = results.every((result) => isReadOnlyResult(result));
	if (!allReadOnly) return "unknown";
	const totalBytes = results.reduce((sum, r) => sum + (r.outputBytes ?? 0), 0);
	if (totalBytes >= threshold) return "unknown";
	return "read-only";
}

/** Tool results that arrived after the last user message. */
export function toolResultsSinceLastUser(
	messages: readonly ToolMessage[],
): ToolOutcome[] {
	let start = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "user") {
			start = i + 1;
			break;
		}
	}

	// Map toolCallId -> command for bash results, taken from the preceding toolCall.
	const commands = new Map<string, string>();
	for (let i = start; i < messages.length; i++) {
		const msg = messages[i];
		if (msg?.role === "toolCall" && msg.toolCallId && msg.command) {
			commands.set(msg.toolCallId, msg.command);
		}
	}

	const results: ToolOutcome[] = [];
	for (let i = start; i < messages.length; i++) {
		const message = messages[i];
		if (message?.role !== "toolResult" || typeof message.toolName !== "string") continue;
		const bytes = estimateOutputBytes(message.content);
		let text = "";
		if (typeof message.content === "string") text = message.content;
		else if (Array.isArray(message.content)) {
			text = message.content
				.map((b) => (typeof b === "string" ? b : (b && typeof b === "object" && "text" in b ? String((b as { text?: unknown }).text ?? "") : "")))
				.join("\n");
		}
		const command = message.toolCallId ? commands.get(message.toolCallId) : undefined;
		results.push({
			toolName: message.toolName,
			isError: message.isError === true,
			outputBytes: bytes,
			hasStackTrace: hasStackTraceText(text),
			exitCode: message.toolName === "bash" ? bashExitCode(text) : undefined,
			command,
		});
	}
	return results;
}

/** Deterministic signals derived from the previous turn's tool results. */
export interface ContextSignals {
	toolCount: number;
	mutatingCount: number;
	readOnlyCount: number;
	totalBytes: number;
	hasEmptyOutput: boolean;
	/** All results were cheap view commands (ls/grep/cat/find/glob or read-only bash),
	 * not heavy reading (`read` / `web_fetch`). */
	simpleViewOnly: boolean;
	consecutiveFailures: number;
	consecutiveSuccesses: number;
}

type ComputeSignalsOptions = {
	/** Bash command prefixes treated as read-only (e.g. `git status`, `cat`). */
	bashReadOnlyPatterns?: ReadonlySet<string>;
};

/** Compute `ContextSignals` from tool results and message history. */
export function computeSignals(
	results: readonly ToolOutcome[],
	consecutiveFailures: number,
	consecutiveSuccesses: number,
	options: ComputeSignalsOptions = {},
): ContextSignals {
	let mutatingCount = 0;
	let readOnlyCount = 0;
	let totalBytes = 0;
	let hasEmptyOutput = false;
	let simpleViewOnly = results.length > 0;

	const patterns = options.bashReadOnlyPatterns;

	const isLightViewResult = (result: ToolOutcome): boolean => {
		if (LIGHT_READ_ONLY_TOOLS.has(result.toolName)) return true;
		if (result.toolName === "bash" && result.command && patterns?.size) {
			const cmd = result.command.trim();
			for (const pattern of patterns) {
				if (cmd.startsWith(pattern)) return true;
			}
		}
		return false;
	};

	for (const result of results) {
		totalBytes += result.outputBytes ?? 0;
		if ((result.outputBytes ?? 0) === 0) hasEmptyOutput = true;
		if (MUTATING_TOOLS.has(result.toolName)) mutatingCount++;
		else if (READ_ONLY_TOOLS.has(result.toolName)) readOnlyCount++;
		if (!isLightViewResult(result)) simpleViewOnly = false;
	}

	return {
		toolCount: results.length,
		mutatingCount,
		readOnlyCount,
		totalBytes,
		hasEmptyOutput,
		simpleViewOnly,
		consecutiveFailures,
		consecutiveSuccesses,
	};
}

/**
 * Resolve the thinking level for one request, exactly per DESIGN.md §4.
 *
 * - `base === "off"` → always `off`, source `"off"`. Nothing raises it.
 * - `base > off` → effective floor is the higher of `minLevel` and `"minimal"`;
 *   the extension never auto-lowers to `off`.
 * - `user` / `retry` → `base`.
 * - `continuation` → see rule table.
 * - `direct` → `clamp(directLevel)`.
 *
 * Returns the level and a status-line source tag.
 */
/** The subset of a route request the rules need. */
export interface RouteInput {
	thinkingLevel: unknown;
	reason: string;
	messages: readonly ToolMessage[];
}

export function resolveLevel(
	request: RouteInput,
	config: {
		minLevel: Level;
		maxLevel: Level;
		directLevel: Level;
		downshiftContinuations: boolean;
		downshiftSteps: number;
		upshiftOnFailure: boolean;
		upshiftSteps: number;
		readOnlyThreshold: number;
		holdOnMutating: boolean;
		downshiftOnNoTools: boolean;
		aggressiveReadOnlyDownshift: boolean;
		downshiftOnEmptyOutput: boolean;
		upshiftOnMultipleTools: boolean;
		upshiftOnMutatingSequence: boolean;
		upshiftOnLargeOutput: boolean;
		upshiftOnConsecutiveFailures: number;
		downshiftOnConsecutiveSuccesses: number;
		bashReadOnlyPatterns?: string[];
		/** Hold at base on read-only continuations that only used cheap view commands. */
		holdOnLightReadOnly: boolean;
	},
	signals: ContextSignals = {
		toolCount: 0,
		mutatingCount: 0,
		readOnlyCount: 0,
		totalBytes: 0,
		hasEmptyOutput: false,
		simpleViewOnly: false,
		consecutiveFailures: 0,
		consecutiveSuccesses: 0,
	},
): { level: Level; source: string } {
	const base = isLevel(request.thinkingLevel) ? request.thinkingLevel : "medium";

	// Absolute rule: off is absolute. Nothing raises it.
	if (base === "off") return { level: "off", source: "off" };

	// Effective floor: higher of minLevel and "minimal"; never auto-lower to off.
	const floor = levelIndex(config.minLevel) >= levelIndex("minimal") ? config.minLevel : "minimal";
	const ceiling = config.maxLevel;

	if (request.reason === "user") return { level: base, source: "base" };
	if (request.reason === "retry") return { level: base, source: "retry" };
	if (request.reason === "direct") {
		const level = clampLevel(config.directLevel, floor, ceiling, base);
		return { level, source: "direct" };
	}

	// continuation
	const results = toolResultsSinceLastUser(request.messages);
	const kind = continuationKind(results, config.readOnlyThreshold, new Set(config.bashReadOnlyPatterns ?? []));

	let downshift = 0;
	let upshift = 0;

	if (kind === "read-only") {
		if (config.downshiftContinuations) {
			downshift += config.downshiftSteps;
			if (
				config.aggressiveReadOnlyDownshift &&
				signals.readOnlyCount <= 2 &&
				signals.totalBytes < config.readOnlyThreshold
			) {
				downshift += config.downshiftSteps;
			}
			if (config.downshiftOnEmptyOutput && signals.hasEmptyOutput) {
				downshift += 1;
			}
		}
		// Light read-only (cheap view commands only): hold at base instead of downshifting.
		if (config.holdOnLightReadOnly && signals.simpleViewOnly) {
			downshift = 0;
		}
	}

	if (kind === "failed") {
		if (config.upshiftOnFailure) upshift += config.upshiftSteps;
		if (
			config.upshiftOnConsecutiveFailures > 0 &&
			signals.consecutiveFailures >= config.upshiftOnConsecutiveFailures
		) {
			upshift += 1;
		}
	}

	if (kind === "mutating") {
		if (config.upshiftOnMutatingSequence && signals.mutatingCount >= 2) upshift += 1;
		if (config.upshiftOnMultipleTools && signals.toolCount >= 3) upshift += 1;
		if (!config.holdOnMutating) downshift += config.downshiftSteps;
	}

	if (kind === "unknown") {
		if (config.downshiftOnNoTools && signals.toolCount === 0) downshift += 1;
		if (config.upshiftOnLargeOutput && signals.totalBytes >= config.readOnlyThreshold) upshift += 1;
	}

	if (
		config.downshiftOnConsecutiveSuccesses > 0 &&
		signals.consecutiveSuccesses >= config.downshiftOnConsecutiveSuccesses
	) {
		downshift += 1;
	}

	const netSteps = upshift - downshift;
	if (netSteps === 0) {
		// No net move: "held" when tool results existed, "base" when they did not.
		const source = kind === "unknown" ? "base" : "held";
		return { level: base, source };
	}
	const level = stepLevel(base, netSteps, floor, ceiling);
	return { level, source: netSteps > 0 ? "upshift" : "downshift" };
}
