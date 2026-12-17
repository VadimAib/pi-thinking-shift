/**
 * Config file: `$PI_CODING_AGENT_DIR/pi-thinking-shift.json`, default
 * `~/.pi/agent/pi-thinking-shift.json`. Missing or broken files fall back to
 * defaults; a broken file never stops pi from starting.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Level } from "./rules.ts";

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
	/** Step up after a stack trace or non-zero bash exit. */
	upshiftOnFailure: boolean;
	/** Show the last routing decision in the status line. */
	showStatus: boolean;
	/** Write defaultProvider/defaultModel when defaultModel is unset. */
	autoActivate: boolean;
	/** Treat a physical model picked in /model as the routing target. */
	followModelSwitch: boolean;
}

export const DEFAULT_CONFIG: Config = {
	minLevel: "off",
	maxLevel: "max",
	directLevel: "low",
	downshiftContinuations: true,
	upshiftOnFailure: false,
	showStatus: true,
	autoActivate: true,
	followModelSwitch: true,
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

/** Merge a parsed JSON object over the defaults. Unknown fields are ignored, bad values replaced. */
export function normalizeConfig(raw: unknown): Config {
	const root = asRecord(raw);
	return {
		minLevel: asLevel(root.minLevel, DEFAULT_CONFIG.minLevel),
		maxLevel: asLevel(root.maxLevel, DEFAULT_CONFIG.maxLevel),
		directLevel: asLevel(root.directLevel, DEFAULT_CONFIG.directLevel),
		downshiftContinuations: asBoolean(root.downshiftContinuations, DEFAULT_CONFIG.downshiftContinuations),
		upshiftOnFailure: asBoolean(root.upshiftOnFailure, DEFAULT_CONFIG.upshiftOnFailure),
		showStatus: asBoolean(root.showStatus, DEFAULT_CONFIG.showStatus),
		autoActivate: asBoolean(root.autoActivate, DEFAULT_CONFIG.autoActivate),
		followModelSwitch: asBoolean(root.followModelSwitch, DEFAULT_CONFIG.followModelSwitch),
	};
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
