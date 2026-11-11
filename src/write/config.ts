import { promises as fs } from "node:fs";
import * as path from "node:path";
import { resolveMaybeRelative, realpathIfExists } from "./path-utils.js";

export type SymlinkPolicy = "resolve" | "lexical";

export type SettingsShape = {
	writeAllowDirs?: unknown;
	writePolicy?: {
		allowedDirs?: unknown;
	};
	piWriteGuard?: {
		allowedDirs?: unknown;
		symlinkPolicy?: unknown;
	};
	piWritePermit?: {
		allowedDirs?: unknown;
	};
};

export type NonEmptyDirs = [string, ...string[]];

type ConfigSource = "flag" | "env" | "session" | "settings" | "command";

export class WriteGuardConfigError extends Error {
	constructor(source: ConfigSource, detail = "must name at least one directory. Give at least one directory, or use read-only discuss mode if you intend to forbid all writes.", label?: string) {
		const sourceLabel =
			label ??
			(source === "flag" ? "--write-guard" : source === "env" ? "PI_WRITE_GUARD_DIRS" : source === "settings" ? ".pi/settings.json" : source === "command" ? "/focus-write-guard" : "the session override");
		super(`Write guard configuration is invalid: ${sourceLabel} ${detail}`);
		this.name = "WriteGuardConfigError";
	}
}

export function requireNonEmptyDirs(dirs: string[], source: ConfigSource): NonEmptyDirs {
	if (dirs.length === 0) throw new WriteGuardConfigError(source);
	return dirs as NonEmptyDirs;
}

export type SessionOverride =
	| { mode: "allow"; dirs: NonEmptyDirs }
	| { mode: "off" };

async function readProjectSettings(projectCwd: string): Promise<SettingsShape | null> {
	const settingsPath = path.join(projectCwd, ".pi", "settings.json");
	let raw: string;
	try {
		raw = await fs.readFile(settingsPath, "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new WriteGuardConfigError("settings", "cannot be read. Fix or remove the invalid configuration.");
	}
	try {
		return JSON.parse(raw) as SettingsShape;
	} catch {
		throw new WriteGuardConfigError("settings", "contains malformed JSON. Fix or remove the invalid configuration.");
	}
}

export async function loadProjectAllowedDirs(projectCwd: string): Promise<NonEmptyDirs | null> {
	const json = await readProjectSettings(projectCwd);
	if (json === null) return null;
	const candidate =
		json.piWriteGuard && typeof json.piWriteGuard === "object" && "allowedDirs" in json.piWriteGuard ? json.piWriteGuard.allowedDirs :
		json.piWritePermit && typeof json.piWritePermit === "object" && "allowedDirs" in json.piWritePermit ? json.piWritePermit.allowedDirs :
		json.writePolicy && typeof json.writePolicy === "object" && "allowedDirs" in json.writePolicy ? json.writePolicy.allowedDirs :
		"writeAllowDirs" in json ? json.writeAllowDirs : undefined;
	if (candidate === undefined) return null;
	if (!Array.isArray(candidate) || !candidate.every((v) => typeof v === "string")) {
		throw new WriteGuardConfigError("settings", "must contain an allowedDirs array of strings.");
	}
	return requireNonEmptyDirs(candidate, "settings");
}

export async function loadProjectSymlinkPolicy(projectCwd: string): Promise<SymlinkPolicy | null> {
	const json = await readProjectSettings(projectCwd);
	if (json === null) return null;
	const section = json.piWriteGuard;
	if (section === undefined || section === null || typeof section !== "object") return null;
	if (!("symlinkPolicy" in section) || section.symlinkPolicy === undefined) return null;
	const value = section.symlinkPolicy;
	if (value === "resolve" || value === "lexical") return value;
	throw new WriteGuardConfigError("settings", `piWriteGuard.symlinkPolicy must be "resolve" or "lexical", got ${JSON.stringify(value)}.`);
}

export function getEffectiveSymlinkPolicy(
	flagValue: boolean | undefined,
	envValue: string | undefined,
	settingsValue: SymlinkPolicy | null,
): SymlinkPolicy {
	if (flagValue) return "lexical";
	if (envValue !== undefined) {
		if (envValue === "resolve" || envValue === "lexical") return envValue;
		throw new WriteGuardConfigError("env", `must be "resolve" or "lexical", got ${JSON.stringify(envValue)}.`, "PI_WRITE_GUARD_SYMLINK_POLICY");
	}
	if (settingsValue !== null) return settingsValue;
	return "resolve";
}

export function parseFlagAllowedDirs(flagValue: unknown): NonEmptyDirs | null {
	if (typeof flagValue !== "string") return null;
	return requireNonEmptyDirs(flagValue.trim().split(",").map((s) => s.trim()).filter(Boolean), "flag");
}

export function parseDirsArgList(args: string): string[] {
	return args.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

export type IncrementalOp = { kind: "add" | "remove"; dir: string };

export function parseIncrementalOps(args: string): IncrementalOp[] | null {
	const tokens = parseDirsArgList(args);
	if (tokens.length === 0) return null;
	const hasPrefix = tokens.some((t) => t.startsWith("+") || t.startsWith("-"));
	if (!hasPrefix) return null;
	return tokens.map((t) => {
		if (t.startsWith("+")) {
			if (t.length === 1) throw new WriteGuardConfigError("command", "the \"+\" token needs a directory after it, e.g. +docs.");
			return { kind: "add" as const, dir: t.slice(1) };
		}
		if (t.startsWith("-")) {
			if (t.length === 1) throw new WriteGuardConfigError("command", "the \"-\" token needs a directory after it, e.g. -docs.");
			return { kind: "remove" as const, dir: t.slice(1) };
		}
		throw new WriteGuardConfigError("command", "incremental edit mode (+dir / -dir) cannot be mixed with plain directory tokens: \"" + t + "\".");
	});
}

export async function applyIncrementalOps(
	baseDirs: string[],
	ops: IncrementalOp[],
	cwd: string,
): Promise<{ dirs: string[]; removedMissing: string[] }> {
	const canonicalize = (d: string) => realpathIfExists(resolveMaybeRelative(d, cwd));
	let dirs = [...baseDirs];
	const removedMissing: string[] = [];
	for (const op of ops) {
		const dir = op.dir;
		const canonical = await canonicalize(dir);
		if (op.kind === "add") {
			let alreadyPresent = false;
			for (const d of dirs) {
				if (await canonicalize(d) === canonical) { alreadyPresent = true; break; }
			}
			if (!alreadyPresent) dirs.push(dir);
		} else {
			const kept: string[] = [];
			let matched = false;
			for (const d of dirs) {
				if (await canonicalize(d) === canonical) { matched = true; continue; }
				kept.push(d);
			}
			dirs = matched ? kept : dirs;
			if (!matched) removedMissing.push(dir);
		}
	}
	return { dirs, removedMissing };
}

export function formatResolvedList(resolvedDirs: string[]): string {
	return resolvedDirs.length > 0 ? resolvedDirs.map((d) => `- ${d}`).join("\n") : "(none)";
}

export type EffectivePolicy =
	| { enforce: false; source: "none" | "session(off)"; dirs: null; symlinkPolicy: SymlinkPolicy }
	| { enforce: true; source: "flag" | "env" | "session" | "settings"; dirs: NonEmptyDirs; symlinkPolicy: SymlinkPolicy };

export async function getEffectivePolicy(
	flagValue: unknown,
	sessionOverride: SessionOverride | null,
	cwd: string,
	symlinkPolicy: SymlinkPolicy = "resolve",
): Promise<EffectivePolicy> {
	const flagDirs = parseFlagAllowedDirs(flagValue);
	const envValue = process.env.PI_WRITE_GUARD_DIRS;
	const envDirs = envValue === undefined ? null : requireNonEmptyDirs(envValue.trim().split(",").map((s) => s.trim()).filter(Boolean), "env");
	const settingsDirs = await loadProjectAllowedDirs(cwd);

	if (sessionOverride?.mode === "off") {
		return { enforce: false, source: "session(off)", dirs: null, symlinkPolicy };
	}
	if (sessionOverride?.mode === "allow") {
		return { enforce: true, source: "session", dirs: requireNonEmptyDirs(sessionOverride.dirs, "session"), symlinkPolicy };
	}
	if (flagDirs !== null) {
		return { enforce: true, source: "flag", dirs: flagDirs, symlinkPolicy };
	}
	if (envDirs !== null) {
		return { enforce: true, source: "env", dirs: envDirs, symlinkPolicy };
	}


	if (settingsDirs !== null) {
		return { enforce: true, source: "settings", dirs: requireNonEmptyDirs(settingsDirs, "settings"), symlinkPolicy };
	}

	return { enforce: false, source: "none", dirs: null, symlinkPolicy };
}

export async function resolveAllowedDirs(dirs: string[], cwd: string): Promise<string[]> {
	return Promise.all(dirs.map(async (d) => realpathIfExists(resolveMaybeRelative(d, cwd))));
}
