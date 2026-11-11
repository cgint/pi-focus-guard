# Plan: Write-guard symlink policy

Date: 2026-11-11
Status: planned (implementation delegated via herdr session)

Implements the requirements in `2_requirements__write-guard-symlink-policy.md`.

## Architecture overview

All write checks funnel through one choke point:

```
tool_call (write/edit)  ─┐
                         ├─► canonicalizeTargetPath() ─► isPathInside() ─► allow/deny
bash write targets      ─┘        (path-utils.ts)         (path-utils.ts)

allowlist side: resolveAllowedDirs() (config.ts) — realpaths every allowed dir
```

The symlink policy must therefore apply to **both sides** of the comparison: target canonicalization *and* allowlist resolution (in `lexical` mode the allowlist must stay lexically resolved too, or a project reached through a symlinked path would never match).

## Work breakdown

### Task 1 — Policy plumbing (`src/write/config.ts`)

- New type `SymlinkPolicy = "resolve" | "lexical"`.
- Parsing/validation helpers:
  - `parseSettingsSymlinkPolicy(json)` — reads `piWriteGuard.symlinkPolicy`, throws `WriteGuardConfigError("settings", …)` on invalid values.
  - `getEffectiveSymlinkPolicy(flagValue, envValue, settingsValue)` — precedence flag > env > settings, default `"resolve"`.
- Extend `SettingsShape` with `piWriteGuard.symlinkPolicy?: unknown`.
- Extend `EffectivePolicy`/`WriteEffectivePolicy` shape with `symlinkPolicy: SymlinkPolicy` so the active policy carries it. Session-command policy updates inherit the currently active symlink policy.

### Task 2 — Path canonicalization (`src/write/path-utils.ts`)

- Fix dangling-symlink hole: in `canonicalizeTargetPath`'s walk-up loop, detect symlink components with `fs.lstat` (not only `fs.access`), and for dangling links resolve via `fs.readlink` + manual target resolution (relative link targets resolve against the link's parent dir). Cap symlink-chain depth (e.g. 40) to avoid loops; on exceeding the cap, treat as outside/resolution failure → deny.
- Add lexical canonicalization: `lexicalTargetPath(absTarget)` = `path.normalize` only (no fs calls). Only re-attach literal path; no realpath anywhere.
- Keep existing functions' behavior for `resolve` mode (existing callers/tests must pass).

### Task 3 — Wire-up (`src/focus-guard.ts`)

- Compute effective symlink policy at `session_start` (flag `--write-guard-lexical`, env `PI_WRITE_GUARD_SYMLINK_POLICY`, settings) and store it on `activeWritePolicy`.
- Branch on policy in the shared check:
  - `resolve`: current `canonicalizeTargetPath` + realpathed allowlist (unchanged, plus Task 2 fix).
  - `lexical`: `lexicalTargetPath` + lexically-resolved allowlist (`resolveMaybeRelative` only, no realpath).
- Deny message (both write/edit and bash branches): when the effective (canonical) target differs from the written path, append `It resolves via symlink to '<canonical>'` (or equivalent wording) to the detail line.
- Status/activation output notes the active symlink policy (e.g. in `/focus-write-guard` status notify).

### Task 4 — Tests (`test/`)

- `write-config.test.ts`: symlink policy parsing, precedence, invalid-value errors.
- `write-path-utils.test.ts` (new or extend `write-config.test.ts`):
  - dangling symlink whose target lands outside → canonicalizes outside (fix verification).
  - symlink chain with loop → resolution fails safely.
  - relative dangling symlink targets (`ln -s ../outside/x link`).
  - lexical canonicalization is a pure normalize.
- `focus-guard.test.ts`:
  - `resolve` mode: symlink out → denied, message contains the resolved path.
  - `lexical` mode: symlink out → allowed; lexical-outside → denied.
  - bash branch parity for both modes.
  - existing message assertions updated only where the new resolution line is added.

### Task 5 — Docs

- README section: symlink handling, `symlinkPolicy` values, config surface, precedence, and the explicit containment tradeoff of `lexical` mode (R5).

## Verification gate

`npm run precommit` (typecheck + vitest + `npm audit --audit-level=moderate`).

## Risks / notes

- Existing tests assert exact deny strings (`[WRITE DENIED — OUTSIDE APPROVED SCOPE]`, `outside the allowed directories`) — keep the header and existing sentence intact; only append the symlink-resolution line.
- `resolveAllowedDirs` is also used for status display (`updateWriteStatus`) — in `lexical` mode decide display consistently (lexical resolution) so status and enforcement agree.
- Bash `ln` is already detected as a writer command, so symlink creation remains guarded in `resolve` mode.
- TOCTOU (symlink retargeted between check and write) is out of scope; inherent to any non-atomic check.
