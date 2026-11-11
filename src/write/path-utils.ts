import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export function expandHome(p: string): string {
	if (p === "~") return os.homedir();
	if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
	return p;
}

export function resolveMaybeRelative(p: string, cwd: string): string {
	const expanded = expandHome(p);
	return path.isAbsolute(expanded) ? path.normalize(expanded) : path.normalize(path.resolve(cwd, expanded));
}

export async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

export async function realpathIfExists(p: string): Promise<string> {
	try {
		return await fs.realpath(p);
	} catch {
		return p;
	}
}

export class SymlinkResolutionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SymlinkResolutionError";
	}
}

/** Cap for symlink hops while resolving dangling link chains; exceeding it fails safely. */
const MAX_SYMLINK_HOPS = 40;

/**
 * Lexically canonicalize a path for containment checks.
 * Pure: `path.normalize` only, no filesystem access. Symlinks are transparent.
 */
export function lexicalTargetPath(absTargetPath: string): string {
	return path.normalize(absTargetPath);
}

/**
 * Lexically resolve allowlist directories against cwd.
 * Pure: no realpath anywhere, so the result stays comparable with lexicalTargetPath.
 */
export function lexicalAllowedDirs(dirs: string[], cwd: string): string[] {
	return dirs.map((d) => resolveMaybeRelative(d, cwd));
}

/**
 * Canonicalize a path for containment checks.
 * Uses realpath when possible; for non-existent files (common for writes),
 * resolves the nearest existing parent directory then re-attaches the suffix.
 *
 * Dangling symlink components (link whose target does not exist) are resolved
 * via readlink — relative link targets resolve against the link's parent dir —
 * so a write through a dangling link that lands outside the allowlist is
 * canonicalized outside as well (closing the strict-mode escape). Symlink hops
 * are capped at MAX_SYMLINK_HOPS; exceeding the cap (e.g. a loop) or an
 * unreadable dangling link throws SymlinkResolutionError.
 */
export async function canonicalizeTargetPath(absTargetPath: string): Promise<string> {
	const normalizedTarget = path.normalize(absTargetPath);
	if (await fileExists(normalizedTarget)) {
		return await realpathIfExists(normalizedTarget);
	}
	// Non-existent target: walk up to the nearest existing parent, re-attaching
	// each walked-over component as a suffix. Symlink components are detected via
	// lstat (fs.access follows links and would miss dangling ones) and dangling
	// ones are resolved via readlink, splicing the resolved target into the walk.
	let probe = normalizedTarget;
	let suffixParts: string[] = [];
	let symlinkHops = 0;
	for (;;) {
		const parent = path.dirname(probe);
		if (parent === probe) {
			// Reached the filesystem root without an existing parent.
			return path.join(normalizedTarget, ...suffixParts);
		}
		let stat: import("node:fs").Stats | null = null;
		try {
			stat = await fs.lstat(probe);
		} catch {
			stat = null;
		}
		if (stat) {
			if (stat.isSymbolicLink()) {
				if (await fileExists(probe)) {
					// Existing symlink: unchanged behavior — realpath it.
					const real = await realpathIfExists(probe);
					return path.join(real, ...suffixParts);
				}
				// Dangling symlink: resolve the link target and continue the walk.
				symlinkHops += 1;
				if (symlinkHops > MAX_SYMLINK_HOPS) {
					throw new SymlinkResolutionError(
						`Symlink chain exceeds ${MAX_SYMLINK_HOPS} hops while resolving '${normalizedTarget}'.`
					);
				}
				let linkTarget: string;
				try {
					linkTarget = await fs.readlink(probe);
				} catch {
					throw new SymlinkResolutionError(
						`Cannot read dangling symlink '${probe}' while resolving '${normalizedTarget}'.`
					);
				}
				const resolvedLinkTarget = path.isAbsolute(linkTarget)
					? linkTarget
					: path.join(path.dirname(probe), linkTarget);
				probe = path.join(resolvedLinkTarget, ...suffixParts);
				suffixParts = [];
				continue;
			}
			// Existing non-symlink parent: realpath it and re-attach the suffix.
			const realParent = await realpathIfExists(probe);
			return path.join(realParent, ...suffixParts);
		}
		// Non-existent, non-symlink component: re-attach and walk up.
		suffixParts = [path.basename(probe), ...suffixParts];
		probe = parent;
	}
}

export function isPathInside(targetAbs: string, allowedDirAbs: string): boolean {
	const rel = path.relative(allowedDirAbs, targetAbs);
	if (rel === "") return true;
	return !rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel);
}
