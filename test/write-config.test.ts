import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { getEffectivePolicy, parseFlagAllowedDirs, parseDirsArgList, parseIncrementalOps, applyIncrementalOps, loadProjectAllowedDirs, loadProjectSymlinkPolicy, getEffectiveSymlinkPolicy, WriteGuardConfigError } from "../src/write/config.js";
import { promises as fs } from "node:fs";
import * as path from "node:path";

function saveEnv(key: string): string | undefined {
	return process.env[key];
}

function setEnv(key: string, value: string): void {
	process.env[key] = value;
}

function unsetEnv(key: string): void {
	delete process.env[key];
}

describe("write parseFlagAllowedDirs", () => {
	it("parses comma-separated dirs", () => {
		expect(parseFlagAllowedDirs("./docs,./openspec")).toEqual(["./docs", "./openspec"]);
	});

	it("trims whitespace around dirs", () => {
		expect(parseFlagAllowedDirs(" ./docs , ./openspec ")).toEqual(["./docs", "./openspec"]);
	});

	it("throws a configuration error for an empty string", () => {
		expect(() => parseFlagAllowedDirs("")).toThrow(WriteGuardConfigError);
	});

	it("returns null for non-string input", () => {
		expect(parseFlagAllowedDirs(123 as any)).toBeNull();
		expect(parseFlagAllowedDirs(null as any)).toBeNull();
		expect(parseFlagAllowedDirs(undefined as any)).toBeNull();
	});
});

describe("write parseDirsArgList", () => {
	it("splits on commas and whitespace", () => {
		expect(parseDirsArgList("docs,openspec lib")).toEqual(["docs", "openspec", "lib"]);
	});

	it("handles mixed separators", () => {
		expect(parseDirsArgList("docs , openspec   lib")).toEqual(["docs", "openspec", "lib"]);
	});
});

describe("write parseIncrementalOps", () => {
	it("parses add tokens", () => {
		expect(parseIncrementalOps("+/tmp +/data")).toEqual([{ kind: "add", dir: "/tmp" }, { kind: "add", dir: "/data" }]);
	});

	it("parses remove tokens", () => {
		expect(parseIncrementalOps("-/tmp")).toEqual([{ kind: "remove", dir: "/tmp" }]);
	});

	it("returns null for unprefixed tokens (SET mode)", () => {
		expect(parseIncrementalOps("docs,openspec")).toBeNull();
	});

	it("returns null for an empty string", () => {
		expect(parseIncrementalOps("")).toBeNull();
	});

	it("throws for mixed prefixed/unprefixed tokens", () => {
		expect(() => parseIncrementalOps("+/tmp docs")).toThrow(WriteGuardConfigError);
	});

	it("throws for a bare '+' token", () => {
		expect(() => parseIncrementalOps("+")).toThrow(WriteGuardConfigError);
	});

	it("throws for a bare '-' token", () => {
		expect(() => parseIncrementalOps("-")).toThrow(WriteGuardConfigError);
	});

	it("preserves raw dir (e.g. ~/x)", () => {
		expect(parseIncrementalOps("+~/x")).toEqual([{ kind: "add", dir: "~/x" }]);
	});
});

describe("write applyIncrementalOps", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join("/tmp", "pi-focus-incremental-test-"));
		await fs.mkdir(path.join(tmpDir, "docs"), { recursive: true });
		await fs.mkdir(path.join(tmpDir, "openspec"), { recursive: true });
	});

	afterEach(async () => {
		try {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
		catch {
			// ignore
		}
	});

	it("adds to an existing list", async () => {
		const { dirs } = await applyIncrementalOps(["docs"], [{ kind: "add", dir: "openspec" }], tmpDir);
		expect(dirs).toEqual(["docs", "openspec"]);
	});

	it("dedups an add by resolved path", async () => {
		const { dirs } = await applyIncrementalOps(["docs"], [{ kind: "add", dir: "./docs" }], tmpDir);
		expect(dirs).toEqual(["docs"]);
	});

	it("removes an existing dir (any spelling that resolves to the same path)", async () => {
		const { dirs, removedMissing } = await applyIncrementalOps(["docs", "openspec"], [{ kind: "remove", dir: "./docs" }], tmpDir);
		expect(dirs).toEqual(["openspec"]);
		expect(removedMissing).toEqual([]);
	});

	it("records a remove that matches nothing in removedMissing", async () => {
		const { dirs, removedMissing } = await applyIncrementalOps(["docs"], [{ kind: "remove", dir: "nope" }], tmpDir);
		expect(dirs).toEqual(["docs"]);
		expect(removedMissing).toEqual(["nope"]);
	});

	it("removing the last entry empties dirs", async () => {
		const { dirs } = await applyIncrementalOps(["docs"], [{ kind: "remove", dir: "docs" }], tmpDir);
		expect(dirs).toEqual([]);
	});

	it("applies mixed add+remove in order", async () => {
		const { dirs, removedMissing } = await applyIncrementalOps(
			["docs"],
			[{ kind: "add", dir: "openspec" }, { kind: "remove", dir: "docs" }],
			tmpDir,
		);
		expect(dirs).toEqual(["openspec"]);
		expect(removedMissing).toEqual([]);
	});
});

describe("write getEffectivePolicy - PI_WRITE_GUARD_DIRS", () => {
	const FAKE_CWD = "/fake-project";
	let saved: string | undefined;

	beforeEach(() => {
		saved = saveEnv("PI_WRITE_GUARD_DIRS");
	});

	afterEach(() => {
		if (saved === undefined) {
			unsetEnv("PI_WRITE_GUARD_DIRS");
		} else {
			setEnv("PI_WRITE_GUARD_DIRS", saved);
		}
	});

	it("uses env var when set", async () => {
		setEnv("PI_WRITE_GUARD_DIRS", "./src,./test");
		const policy = await getEffectivePolicy(undefined, null, FAKE_CWD);
		expect(policy.enforce).toBe(true);
		expect(policy.source).toBe("env");
		expect(policy.dirs).toEqual(["./src", "./test"]);
	});

	it("throws a configuration error when env var is an empty string", async () => {
		setEnv("PI_WRITE_GUARD_DIRS", "");
		await expect(getEffectivePolicy(undefined, null, FAKE_CWD)).rejects.toThrow(WriteGuardConfigError);
	});

	it("falls through to settings when env var is unset", async () => {
		unsetEnv("PI_WRITE_GUARD_DIRS");
		const policy = await getEffectivePolicy(undefined, null, FAKE_CWD);
		expect(policy.enforce).toBe(false);
		expect(policy.source).toBe("none");
	});

	it("rejects an empty env allowlist beneath a valid flag", async () => {
		setEnv("PI_WRITE_GUARD_DIRS", "");
		await expect(getEffectivePolicy("./flag-dir", null, FAKE_CWD)).rejects.toThrow(WriteGuardConfigError);
	});

	it("rejects an empty flag beneath a session-off override", async () => {
		await expect(getEffectivePolicy("", { mode: "off" }, FAKE_CWD)).rejects.toThrow(WriteGuardConfigError);
	});

	it("CLI flag takes priority over env var when no session override", async () => {
		setEnv("PI_WRITE_GUARD_DIRS", "./env-dir");
		const policy = await getEffectivePolicy("./flag-dir", null, FAKE_CWD);
		expect(policy.enforce).toBe(true);
		expect(policy.source).toBe("flag");
		expect(policy.dirs).toEqual(["./flag-dir"]);
	});

	it("session override takes priority over CLI flag", async () => {
		const policy = await getEffectivePolicy("./flag-dir", { mode: "allow", dirs: ["./session-dir"] }, FAKE_CWD);
		expect(policy.enforce).toBe(true);
		expect(policy.source).toBe("session");
		expect(policy.dirs).toEqual(["./session-dir"]);
	});

	it("session off takes priority over CLI flag", async () => {
		const policy = await getEffectivePolicy("./flag-dir", { mode: "off" }, FAKE_CWD);
		expect(policy.enforce).toBe(false);
		expect(policy.source).toBe("session(off)");
	});

	it("session override takes priority over env var", async () => {
		setEnv("PI_WRITE_GUARD_DIRS", "./env-dir");
		const policy = await getEffectivePolicy(undefined, { mode: "allow", dirs: ["./session-dir"] }, FAKE_CWD);
		expect(policy.enforce).toBe(true);
		expect(policy.source).toBe("session");
		expect(policy.dirs).toEqual(["./session-dir"]);
	});

	it("session off takes priority over env var", async () => {
		setEnv("PI_WRITE_GUARD_DIRS", "./env-dir");
		const policy = await getEffectivePolicy(undefined, { mode: "off" }, FAKE_CWD);
		expect(policy.enforce).toBe(false);
		expect(policy.source).toBe("session(off)");
	});

	it("no session override falls back to env var", async () => {
		setEnv("PI_WRITE_GUARD_DIRS", "./env-dir");
		const policy = await getEffectivePolicy(undefined, null, FAKE_CWD);
		expect(policy.enforce).toBe(true);
		expect(policy.source).toBe("env");
		expect(policy.dirs).toEqual(["./env-dir"]);
	});
});

describe("write loadProjectAllowedDirs", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join("/tmp", "pi-focus-write-guard-test-"));
	});

	afterEach(async () => {
		try {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
		catch {
			// ignore
		}
	});

	it("reads piWriteGuard.allowedDirs", async () => {
		const settings = path.join(tmpDir, ".pi", "settings.json");
		await fs.mkdir(path.dirname(settings), { recursive: true });
		await fs.writeFile(settings, JSON.stringify({ piWriteGuard: { allowedDirs: ["./lib", "./test"] } }));

		const result = await loadProjectAllowedDirs(tmpDir);
		expect(result).toEqual(["./lib", "./test"]);
	});

	it("prefers piWriteGuard over writePolicy", async () => {
		const settings = path.join(tmpDir, ".pi", "settings.json");
		await fs.mkdir(path.dirname(settings), { recursive: true });
		await fs.writeFile(settings, JSON.stringify({
			piWriteGuard: { allowedDirs: ["./new"] },
			writePolicy: { allowedDirs: ["./old"] },
		}));

		const result = await loadProjectAllowedDirs(tmpDir);
		expect(result).toEqual(["./new"]);
	});

	it("falls back to writePolicy when piWriteGuard is absent", async () => {
		const settings = path.join(tmpDir, ".pi", "settings.json");
		await fs.mkdir(path.dirname(settings), { recursive: true });
		await fs.writeFile(settings, JSON.stringify({
			writePolicy: { allowedDirs: ["./legacy"] },
		}));

		const result = await loadProjectAllowedDirs(tmpDir);
		expect(result).toEqual(["./legacy"]);
	});

	it("falls back to writeAllowDirs when both nested keys are absent", async () => {
		const settings = path.join(tmpDir, ".pi", "settings.json");
		await fs.mkdir(path.dirname(settings), { recursive: true });
		await fs.writeFile(settings, JSON.stringify({ writeAllowDirs: ["./flat"] }));

		const result = await loadProjectAllowedDirs(tmpDir);
		expect(result).toEqual(["./flat"]);
	});

	it("throws a configuration error when allowedDirs is empty", async () => {
		const saved = saveEnv("PI_WRITE_GUARD_DIRS");
		unsetEnv("PI_WRITE_GUARD_DIRS");
		try {
			const settings = path.join(tmpDir, ".pi", "settings.json");
			await fs.mkdir(path.dirname(settings), { recursive: true });
			await fs.writeFile(settings, JSON.stringify({ piWriteGuard: { allowedDirs: [] } }));

			await expect(getEffectivePolicy(undefined, null, tmpDir)).rejects.toThrow(WriteGuardConfigError);
		} finally {
			if (saved === undefined) unsetEnv("PI_WRITE_GUARD_DIRS");
			else setEnv("PI_WRITE_GUARD_DIRS", saved);
		}
	});

	it("rejects an empty settings allowlist beneath a session-off override", async () => {
		const saved = saveEnv("PI_WRITE_GUARD_DIRS");
		unsetEnv("PI_WRITE_GUARD_DIRS");
		try {
			const settings = path.join(tmpDir, ".pi", "settings.json");
			await fs.mkdir(path.dirname(settings), { recursive: true });
			await fs.writeFile(settings, JSON.stringify({ piWriteGuard: { allowedDirs: [] } }));

			await expect(getEffectivePolicy(undefined, { mode: "off" }, tmpDir)).rejects.toThrow(WriteGuardConfigError);
		} finally {
			if (saved === undefined) unsetEnv("PI_WRITE_GUARD_DIRS");
			else setEnv("PI_WRITE_GUARD_DIRS", saved);
		}
	});

	it("throws a configuration error when settings cannot be read", async () => {
		const settings = path.join(tmpDir, ".pi", "settings.json");
		await fs.mkdir(settings, { recursive: true });

		await expect(loadProjectAllowedDirs(tmpDir)).rejects.toThrow(WriteGuardConfigError);
	});

	it("throws a configuration error for malformed settings JSON", async () => {
		const settings = path.join(tmpDir, ".pi", "settings.json");
		await fs.mkdir(path.dirname(settings), { recursive: true });
		await fs.writeFile(settings, "{");

		await expect(loadProjectAllowedDirs(tmpDir)).rejects.toThrow(WriteGuardConfigError);
	});

	it("throws a configuration error for a non-array allowedDirs value", async () => {
		const settings = path.join(tmpDir, ".pi", "settings.json");
		await fs.mkdir(path.dirname(settings), { recursive: true });
		await fs.writeFile(settings, JSON.stringify({ piWriteGuard: { allowedDirs: "docs" } }));

		await expect(loadProjectAllowedDirs(tmpDir)).rejects.toThrow(WriteGuardConfigError);
	});

	it("throws a configuration error when allowedDirs contains a non-string member", async () => {
		const settings = path.join(tmpDir, ".pi", "settings.json");
		await fs.mkdir(path.dirname(settings), { recursive: true });
		await fs.writeFile(settings, JSON.stringify({ piWriteGuard: { allowedDirs: ["./docs", 1] } }));

		await expect(loadProjectAllowedDirs(tmpDir)).rejects.toThrow(WriteGuardConfigError);
	});

	it("throws a configuration error when an explicit list filters to empty", async () => {
		const settings = path.join(tmpDir, ".pi", "settings.json");
		await fs.mkdir(path.dirname(settings), { recursive: true });
		await fs.writeFile(settings, JSON.stringify({ piWriteGuard: { allowedDirs: [1, false] } }));

		await expect(loadProjectAllowedDirs(tmpDir)).rejects.toThrow(WriteGuardConfigError);
	});

	it("returns null when no config keys present", async () => {
		const settings = path.join(tmpDir, ".pi", "settings.json");
		await fs.mkdir(path.dirname(settings), { recursive: true });
		await fs.writeFile(settings, JSON.stringify({ foo: "bar" }));

		const result = await loadProjectAllowedDirs(tmpDir);
		expect(result).toBeNull();
	});

	it("returns null when .pi/settings.json does not exist", async () => {
		const result = await loadProjectAllowedDirs(tmpDir);
		expect(result).toBeNull();
	});
});

describe("write loadProjectSymlinkPolicy", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join("/tmp", "pi-focus-symlink-policy-test-"));
	});

	afterEach(async () => {
		try {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
		catch {
			// ignore
		}
	});

	async function writeSettings(obj: unknown): Promise<void> {
		const settings = path.join(tmpDir, ".pi", "settings.json");
		await fs.mkdir(path.dirname(settings), { recursive: true });
		await fs.writeFile(settings, JSON.stringify(obj));
	}

	it("returns null when no settings file exists", async () => {
		await expect(loadProjectSymlinkPolicy(tmpDir)).resolves.toBeNull();
	});

	it("returns null when settings present but piWriteGuard absent", async () => {
		await writeSettings({ foo: "bar" });
		await expect(loadProjectSymlinkPolicy(tmpDir)).resolves.toBeNull();
	});

	it("returns null when piWriteGuard present but no symlinkPolicy key", async () => {
		await writeSettings({ piWriteGuard: { allowedDirs: ["./docs"] } });
		await expect(loadProjectSymlinkPolicy(tmpDir)).resolves.toBeNull();
	});

	it("returns \"resolve\" when set", async () => {
		await writeSettings({ piWriteGuard: { symlinkPolicy: "resolve" } });
		await expect(loadProjectSymlinkPolicy(tmpDir)).resolves.toBe("resolve");
	});

	it("returns \"lexical\" when set", async () => {
		await writeSettings({ piWriteGuard: { symlinkPolicy: "lexical" } });
		await expect(loadProjectSymlinkPolicy(tmpDir)).resolves.toBe("lexical");
	});

	it("throws a configuration error including the invalid value", async () => {
		await writeSettings({ piWriteGuard: { symlinkPolicy: "banana" } });
		await expect(loadProjectSymlinkPolicy(tmpDir)).rejects.toThrow(WriteGuardConfigError);
		await expect(loadProjectSymlinkPolicy(tmpDir)).rejects.toThrow("banana");
	});

	it("throws a configuration error for malformed settings JSON", async () => {
		const settings = path.join(tmpDir, ".pi", "settings.json");
		await fs.mkdir(path.dirname(settings), { recursive: true });
		await fs.writeFile(settings, "{");
		await expect(loadProjectSymlinkPolicy(tmpDir)).rejects.toThrow(WriteGuardConfigError);
	});
});

describe("write getEffectiveSymlinkPolicy", () => {
	it("flag true wins over env and settings", () => {
		expect(getEffectiveSymlinkPolicy(true, "resolve", "resolve")).toBe("lexical");
		expect(getEffectiveSymlinkPolicy(true, "lexical", "resolve")).toBe("lexical");
	});

	it("flag true wins even when env holds an invalid value (flag short-circuits)", () => {
		expect(getEffectiveSymlinkPolicy(true, "bogus", null)).toBe("lexical");
	});

	it("env \"lexical\" wins over settings when flag falsy", () => {
		expect(getEffectiveSymlinkPolicy(false, "lexical", "resolve")).toBe("lexical");
	});

	it("env \"resolve\" beats settings \"lexical\" when flag falsy", () => {
		expect(getEffectiveSymlinkPolicy(false, "resolve", "lexical")).toBe("resolve");
	});

	it("settings value is used when flag falsy and env undefined", () => {
		expect(getEffectiveSymlinkPolicy(false, undefined, "lexical")).toBe("lexical");
		expect(getEffectiveSymlinkPolicy(undefined, undefined, "resolve")).toBe("resolve");
	});

	it("defaults to \"resolve\" when all sources absent", () => {
		expect(getEffectiveSymlinkPolicy(undefined, undefined, null)).toBe("resolve");
	});

	it("throws a configuration error naming PI_WRITE_GUARD_SYMLINK_POLICY for an invalid env value", () => {
		expect(() => getEffectiveSymlinkPolicy(false, "bogus", null)).toThrow(WriteGuardConfigError);
		expect(() => getEffectiveSymlinkPolicy(undefined, "bogus", "lexical")).toThrow("PI_WRITE_GUARD_SYMLINK_POLICY");
		expect(() => getEffectiveSymlinkPolicy(undefined, "bogus", null)).toThrow("bogus");
	});
});

describe("write getEffectivePolicy - symlinkPolicy", () => {
	const FAKE_CWD = "/fake-project";
	let saved: string | undefined;

	beforeEach(() => {
		saved = saveEnv("PI_WRITE_GUARD_DIRS");
		unsetEnv("PI_WRITE_GUARD_DIRS");
	});

	afterEach(() => {
		if (saved === undefined) unsetEnv("PI_WRITE_GUARD_DIRS");
		else setEnv("PI_WRITE_GUARD_DIRS", saved);
	});

	it("3-arg call defaults symlinkPolicy to \"resolve\" (flag source)", async () => {
		const policy = await getEffectivePolicy("./docs", null, FAKE_CWD);
		expect(policy.enforce).toBe(true);
		expect(policy.source).toBe("flag");
		expect(policy.symlinkPolicy).toBe("resolve");
	});

	it("4-arg \"lexical\" is carried into a flag-source policy", async () => {
		const policy = await getEffectivePolicy("./docs", null, FAKE_CWD, "lexical");
		expect(policy.source).toBe("flag");
		expect(policy.symlinkPolicy).toBe("lexical");
	});

	it("4-arg \"lexical\" is carried into a session-allow policy", async () => {
		const policy = await getEffectivePolicy(undefined, { mode: "allow", dirs: ["docs"] }, FAKE_CWD, "lexical");
		expect(policy.enforce).toBe(true);
		expect(policy.source).toBe("session");
		expect(policy.symlinkPolicy).toBe("lexical");
	});

	it("4-arg \"resolve\" is carried into a session-allow policy", async () => {
		const policy = await getEffectivePolicy(undefined, { mode: "allow", dirs: ["docs"] }, FAKE_CWD, "resolve");
		expect(policy.source).toBe("session");
		expect(policy.symlinkPolicy).toBe("resolve");
	});

	it("\"none\" policy still carries the active symlink policy", async () => {
		const policy = await getEffectivePolicy(undefined, null, FAKE_CWD, "lexical");
		expect(policy.enforce).toBe(false);
		expect(policy.source).toBe("none");
		expect(policy.symlinkPolicy).toBe("lexical");
	});
});
