# Requirements: Write-guard symlink policy

Date: 2026-11-11
Status: scoped

## Problem

The write guard resolves every write target to its real disk location (realpath) before comparing against the allowlist. When a symlink inside the project points elsewhere on disk, writes through that symlink are denied even though the written path is lexically inside the allowed directory:

```
/dir-a                ← agent starts here, guard allows "."
/dir-a/xyz → /mnt/test/hammok

write to /dir-a/xyz/f
  → resolves to /mnt/test/hammok/f → outside /dir-a → DENIED
```

Two deficiencies:

1. **No transparency**: the deny message never mentions that a symlink caused the denial or shows the real destination. Users perceive a bug.
2. **No choice**: users who intentionally use symlinked trees (e.g. symlinked data directories) cannot opt into treating in-tree symlinks as transparent (Apache `FollowSymLinks`-style), short of listing every real target in the allowlist.

Additionally, a **verified security hole** exists in the current strict mode: a *dangling* symlink inside the tree (target does not exist yet) is not resolved — `fs.access`/`fs.realpath` both fail, the guard falls back to the literal path, allows the write, and the actual write lands outside the allowlist.

## Requirements

### R1 — Symlink policy option `symlinkPolicy`

Two values:

| Value | Meaning |
|---|---|
| `resolve` (default) | Current strict behavior: follow symlinks, compare real destinations. With R3 fix applied. |
| `lexical` | Compare the path *as written*, resolved against cwd only. Symlinks are transparent: `/dir-a/xyz/f` is allowed under allowlist `.` even if it lands at `/mnt/test/hammok/f`. |

### R2 — Configuration surface

Precedence (later overrides earlier, mirroring existing allowlist precedence style):

1. Settings file `.pi/settings.json`: `piWriteGuard.symlinkPolicy`
2. Env var: `PI_WRITE_GUARD_SYMLINK_POLICY`
3. Startup flag: `--write-guard-lexical` (sets `lexical`; absence = default `resolve`)

Invalid values (e.g. typo) produce a startup config error in the existing `WriteGuardConfigError` style.

The `/focus-write-guard` session command keeps managing the allowlist only; symlink policy is not changed mid-session.

### R3 — Fix dangling-symlink escape in `resolve` mode

In `resolve` mode, symlink components that do not yet resolve (dangling links) must be resolved via their link target (readlink + manual resolution, with a loop cap for symlink chains), so a write that will land outside the allowlist is denied.

### R4 — Self-explanatory deny message

When a write is denied and the canonical target differs from the written path (symlink involved), the deny reason must state both, e.g.:

```
Write operation to '/dir-a/xyz/f' is outside the allowed directories.
It resolves via symlink to '/mnt/test/hammok/f'.
```

Applies to both the `write`/`edit` branch and the bash branch.

### R5 — Explicit tradeoff documentation

`lexical` mode is a documented, deliberate weakening of containment (an in-tree symlink may point anywhere, including outside the project and the user's home). README/feature docs must state this; the activation output should note which symlink policy is active.

## Acceptance criteria

- [ ] Default behavior unchanged (`resolve`): existing tests pass.
- [ ] `lexical` mode: write via in-tree symlink pointing outside the tree is allowed; write to a lexically-outside path is still denied.
- [ ] `resolve` mode: dangling symlink whose target resolves outside the allowlist is denied (hole closed).
- [ ] Deny messages show the symlink resolution when canonical ≠ written path.
- [ ] All three config surfaces work with correct precedence; invalid values error clearly.
- [ ] `npm run precommit` passes.
