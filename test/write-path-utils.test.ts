import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	canonicalizeTargetPath,
	SymlinkResolutionError,
	lexicalTargetPath,
	lexicalAllowedDirs,
	isPathInside,
} from "../src/write/path-utils.js";

describe("write canonicalizeTargetPath - symlink resolution", () => {
	let root: string;
	let proj: string;
	let docs: string;
	let outside: string;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-focus-path-utils-test-"));
		proj = path.join(root, "proj");
		docs = path.join(proj, "docs");
		outside = path.join(root, "outside");
		await fs.mkdir(docs, { recursive: true });
		await fs.mkdir(outside, { recursive: true });
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	it("resolves a dangling in-tree symlink to its outside destination (strict-mode hole closed)", async () => {
		const link = path.join(docs, "link");
		await fs.symlink(path.join(outside, "dir"), link); // target does not exist yet

		const result = await canonicalizeTargetPath(path.join(docs, "link", "f.txt"));

		expect(result).toBe(path.join(await fs.realpath(outside), "dir", "f.txt"));
		expect(isPathInside(result, await fs.realpath(docs))).toBe(false);
	});

	it("resolves a relative dangling link target against the link's parent dir", async () => {
		const a = path.join(proj, "a");
		await fs.mkdir(a);
		const link = path.join(a, "link");
		// Relative target: resolves against proj/a, landing at proj/outside-link/x
		// (outside the docs allowlist but inside proj — expected value is unambiguous).
		await fs.symlink("../outside-link/x", link);

		const result = await canonicalizeTargetPath(path.join(link, "f.txt"));

		expect(result).toBe(path.join(await fs.realpath(proj), "outside-link", "x", "f.txt"));
	});

	it("resolves a 2-hop dangling symlink chain", async () => {
		const l1 = path.join(docs, "l1");
		const l2 = path.join(docs, "l2");
		await fs.symlink("l2", l1);
		await fs.symlink(path.join(outside, "deep"), l2);

		const result = await canonicalizeTargetPath(path.join(docs, "l1", "f.txt"));

		expect(result).toBe(path.join(await fs.realpath(outside), "deep", "f.txt"));
	});

	it("rejects with SymlinkResolutionError on a symlink loop (a -> b -> a)", async () => {
		const la = path.join(docs, "la");
		const lb = path.join(docs, "lb");
		await fs.symlink("lb", la);
		await fs.symlink("la", lb);

		await expect(canonicalizeTargetPath(path.join(docs, "la", "f.txt"))).rejects.toThrow(SymlinkResolutionError);
	});

	it("rejects with SymlinkResolutionError when the chain exceeds the 40-hop cap", async () => {
		const hops = 41;
		for (let i = 0; i < hops; i++) {
			const target = i === hops - 1 ? path.join(outside, "end") : path.join(docs, `h${i + 1}`);
			await fs.symlink(target, path.join(docs, `h${i}`));
		}

		await expect(canonicalizeTargetPath(path.join(docs, "h0", "f.txt"))).rejects.toThrow(SymlinkResolutionError);
	});

	it("realpathed existing file target (regression)", async () => {
		const file = path.join(docs, "real.txt");
		await fs.writeFile(file, "x");

		expect(await canonicalizeTargetPath(file)).toBe(await fs.realpath(file));
	});

	it("realpathed existing symlink dir target (regression)", async () => {
		const link = path.join(docs, "link-existing");
		await fs.symlink(outside, link);

		const result = await canonicalizeTargetPath(path.join(link, "f.txt"));

		expect(result).toBe(path.join(await fs.realpath(outside), "f.txt"));
	});

	it("re-attaches the suffix under the real parent for non-existent plain paths (regression)", async () => {
		const result = await canonicalizeTargetPath(path.join(docs, "newdir", "f.txt"));

		expect(result).toBe(path.join(await fs.realpath(docs), "newdir", "f.txt"));
	});
});

describe("write lexicalTargetPath", () => {
	it("normalizes dot segments without touching the filesystem", () => {
		expect(lexicalTargetPath("/a/b/../c")).toBe("/a/c");
	});

	it("collapses duplicate separators", () => {
		expect(lexicalTargetPath("/a//b")).toBe("/a/b");
	});
});

describe("write lexicalAllowedDirs", () => {
	let root: string;
	let proj: string;
	let outside: string;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-focus-lexical-dirs-test-"));
		proj = path.join(root, "proj");
		outside = path.join(root, "outside");
		await fs.mkdir(proj);
		await fs.mkdir(outside);
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	it("resolves relative dirs against cwd", () => {
		expect(lexicalAllowedDirs(["./docs"], proj)).toEqual([path.join(proj, "docs")]);
	});

	it("normalizes absolute dirs", () => {
		expect(lexicalAllowedDirs(["/abs/x/../y"], proj)).toEqual(["/abs/y"]);
	});

	it("does NOT realpath a symlinked dir argument", async () => {
		const alias = path.join(proj, "alias");
		await fs.symlink(outside, alias);

		expect(lexicalAllowedDirs(["./alias"], proj)).toEqual([path.join(proj, "alias")]);
		expect(lexicalAllowedDirs(["./alias"], proj)[0]).not.toBe(outside);
	});
});
