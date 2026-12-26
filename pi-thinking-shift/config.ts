/**
 * Config file: `$PI_CODING_AGENT_DIR/pi-thinking-shift.json`, default
 * `~/.pi/agent/pi-thinking-shift.json`. Missing or broken files fall back to
 * defaults; a broken file never stops pi from starting.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Level } from "./rules.ts";
import { levelIndex } from "./rules.ts";

export const CONFIG_FILE_NAME = "pi-thinking-shift.json";

export interface Config {
	/** Lower bound for automatic adjustments. Effective floor is the higher of this and `"minimal"`. */
	minLevel: Level;
	/** Upper bound for automatic adjustments. */
	maxLevel: Level;
	/** Level for direct requests (compaction, extension calls), clamped into [floor, ceiling]. */
	directLevel: Level;
	/** Step down after read-only tool results. */
	downshiftContinuations: boolean;
	/** How many levels to step down on read-only continuation. */
	downshiftSteps: number;
	/** Step up after a stack trace or non-zero bash exit. */
	upshiftOnFailure: boolean;
	/** How many levels to step up on failure. */
	upshiftSteps: number;
	/** Bytes above which read-only output is treated as "large" (not auto-downshifted). */
	readOnlyThreshold: number;
	/** Stay on base level when mutating tools ran. If false, apply downshift even then. */
	holdOnMutating: boolean;
	/** Downshift when no tools ran in the previous turn (plain chat). */
	downshiftOnNoTools: boolean;
	/** Extra downshift when only 1–2 small read-only tools ran (simple lookup). */
	aggressiveReadOnlyDownshift: boolean;
	/** Downshift when tool output is empty. */
	downshiftOnEmptyOutput: boolean;
	/** Upshift when multiple distinct tools ran in one turn. */
	upshiftOnMultipleTools: boolean;
	/** Upshift when multiple mutating tools ran in one turn. */
	upshiftOnMutatingSequence: boolean;
	/** Upshift when read-only output is large (lots of context to reason over). */
	upshiftOnLargeOutput: boolean;
	/** Upshift after N consecutive failures (0 = disabled). */
	upshiftOnConsecutiveFailures: number;
	/** Downshift after N consecutive successes (0 = disabled). */
	downshiftOnConsecutiveSuccesses: number;
	/** Show the last routing decision in the status line. */
	showStatus: boolean;
	/** Write defaultProvider/defaultModel when defaultModel is unset. */
	autoActivate: boolean;
	/** Overwrite defaultProvider/defaultModel with auto/effort on every session start. */
	defaultToEffort: boolean;
	/** Treat a physical model picked in /model as the routing target. */
	followModelSwitch: boolean;
	/** Master switch: when false, the extension dispatches `base` unchanged on every request. */
	enabled: boolean;
	/** Hold at base on read-only continuations that only used cheap view commands
	 * (ls/grep/cat/find/glob or read-only bash) instead of downshifting. */
	holdOnLightReadOnly: boolean;
	/** When true and the user changed the level manually since the last dispatch, hold at `base`
	 * on `continuation` instead of auto downshift/upshift. Defaults to false so the §4 rule
	 * table is unchanged for existing users. */
	respectManualSelection: boolean;
	/** Bash command prefixes treated as read-only (e.g. `git status`, `ls`, `cat`). */
	bashReadOnlyPatterns: string[];
}

export const DEFAULT_CONFIG: Config = {
	minLevel: "off",
	maxLevel: "max",
	directLevel: "low",
	downshiftContinuations: true,
	downshiftSteps: 1,
	upshiftOnFailure: false,
	upshiftSteps: 1,
	readOnlyThreshold: 32 * 1024,
	holdOnMutating: true,
	downshiftOnNoTools: false,
	aggressiveReadOnlyDownshift: false,
	downshiftOnEmptyOutput: false,
	upshiftOnMultipleTools: false,
	upshiftOnMutatingSequence: false,
	upshiftOnLargeOutput: false,
	upshiftOnConsecutiveFailures: 0,
	downshiftOnConsecutiveSuccesses: 0,
	showStatus: true,
	autoActivate: true,
	defaultToEffort: false,
	followModelSwitch: true,
	enabled: true,
	respectManualSelection: false,
	holdOnLightReadOnly: false,
	bashReadOnlyPatterns: [],
};

/** The agent directory pi uses: `$PI_CODING_AGENT_DIR`, else `~/.pi/agent`. */
export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.PI_CODING_AGENT_DIR?.trim();
	if (override) return override;
	return join(homedir(), ".pi", "agent");
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(agentDir(env), CONFIG_FILE_NAME);
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asLevel(value: unknown, fallback: Level): Level {
	return typeof value === "string" && (["off", "minimal", "low", "medium", "high", "xhigh", "max"] as readonly string[]).includes(value)
		? (value as Level)
		: fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

function asNumber(value: unknown, fallback: number): number {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	return fallback;
}

/** Non-negative integer, fallback if negative or non-integer. */
function asCount(value: unknown, fallback: number): number {
	const n = asNumber(value, fallback);
	return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** Ensure `minLevel` <= `maxLevel`; if violated, reset both to defaults. */
function levelOrder(config: Config): Config {
	if (levelIndex(config.minLevel) <= levelIndex(config.maxLevel)) return config;
	return { ...config, minLevel: DEFAULT_CONFIG.minLevel, maxLevel: DEFAULT_CONFIG.maxLevel };
}

/** Merge a parsed JSON object over the defaults. Unknown fields are ignored, bad values replaced. */
export function normalizeConfig(raw: unknown): Config {
	const root = asRecord(raw);
	const merged: Config = {
		minLevel: asLevel(root.minLevel, DEFAULT_CONFIG.minLevel),
		maxLevel: asLevel(root.maxLevel, DEFAULT_CONFIG.maxLevel),
		directLevel: asLevel(root.directLevel, DEFAULT_CONFIG.directLevel),
		downshiftContinuations: asBoolean(root.downshiftContinuations, DEFAULT_CONFIG.downshiftContinuations),
		downshiftSteps: asCount(root.downshiftSteps, DEFAULT_CONFIG.downshiftSteps),
		upshiftOnFailure: asBoolean(root.upshiftOnFailure, DEFAULT_CONFIG.upshiftOnFailure),
		upshiftSteps: asCount(root.upshiftSteps, DEFAULT_CONFIG.upshiftSteps),
		readOnlyThreshold: asCount(root.readOnlyThreshold, DEFAULT_CONFIG.readOnlyThreshold),
		holdOnMutating: asBoolean(root.holdOnMutating, DEFAULT_CONFIG.holdOnMutating),
		downshiftOnNoTools: asBoolean(root.downshiftOnNoTools, DEFAULT_CONFIG.downshiftOnNoTools),
		aggressiveReadOnlyDownshift: asBoolean(root.aggressiveReadOnlyDownshift, DEFAULT_CONFIG.aggressiveReadOnlyDownshift),
		downshiftOnEmptyOutput: asBoolean(root.downshiftOnEmptyOutput, DEFAULT_CONFIG.downshiftOnEmptyOutput),
		upshiftOnMultipleTools: asBoolean(root.upshiftOnMultipleTools, DEFAULT_CONFIG.upshiftOnMultipleTools),
		upshiftOnMutatingSequence: asBoolean(root.upshiftOnMutatingSequence, DEFAULT_CONFIG.upshiftOnMutatingSequence),
		upshiftOnLargeOutput: asBoolean(root.upshiftOnLargeOutput, DEFAULT_CONFIG.upshiftOnLargeOutput),
		upshiftOnConsecutiveFailures: asCount(root.upshiftOnConsecutiveFailures, DEFAULT_CONFIG.upshiftOnConsecutiveFailures),
		downshiftOnConsecutiveSuccesses: asCount(root.downshiftOnConsecutiveSuccesses, DEFAULT_CONFIG.downshiftOnConsecutiveSuccesses),
		showStatus: asBoolean(root.showStatus, DEFAULT_CONFIG.showStatus),
		autoActivate: asBoolean(root.autoActivate, DEFAULT_CONFIG.autoActivate),
		defaultToEffort: asBoolean(root.defaultToEffort, DEFAULT_CONFIG.defaultToEffort),
		followModelSwitch: asBoolean(root.followModelSwitch, DEFAULT_CONFIG.followModelSwitch),
		enabled: asBoolean(root.enabled, DEFAULT_CONFIG.enabled),
		respectManualSelection: asBoolean(root.respectManualSelection, DEFAULT_CONFIG.respectManualSelection),
		holdOnLightReadOnly: asBoolean(root.holdOnLightReadOnly, DEFAULT_CONFIG.holdOnLightReadOnly),
		bashReadOnlyPatterns: Array.isArray(root.bashReadOnlyPatterns)
			? root.bashReadOnlyPatterns.filter((p): p is string => typeof p === "string")
			: DEFAULT_CONFIG.bashReadOnlyPatterns,
	};
	return levelOrder(merged);
}

export interface LoadConfigResult {
	config: Config;
	path: string;
	/** Set when the file exists but could not be read or parsed. */
	error?: string;
	/** Whether the file exists. */
	exists: boolean;
}

/** Read the config file. Never throws. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): LoadConfigResult {
	const path = configPath(env);
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { config: normalizeConfig({}), path, exists: false };
		return { config: normalizeConfig({}), path, exists: true, error: `cannot read ${path}: ${String(error)}` };
	}
	try {
		return { config: normalizeConfig(JSON.parse(text)), path, exists: true };
	} catch (error) {
		return { config: normalizeConfig({}), path, exists: true, error: `invalid JSON in ${path}: ${String(error)}` };
	}
}
