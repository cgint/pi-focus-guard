---
name: repo-maintenance
description: Self-sufficient routine for dependency upgrades, audit hygiene and verified push in this repository. For agents working on this repo; never deployed to extension users.
---

# Repository maintenance routine (self-sufficient)

This skill is the single source of truth for maintaining this repository.
It must remain fully self-sufficient: never depend on resources outside
this repository (no central skill, no external memory).

## Goal & hard rules
- All npm dependencies at latest published versions, MAJOR bumps included.
- npm audit green (exit 0), fixed at ROOT CAUSE (upgrade the vulnerable
  package itself). Never via: lowered audit level, --force, npm audit
  ignore/suppressions, overrides that mask advisories, or downgrade-to-dodge.
- NO restrictions may be loosened to get green. If a temporary measure is
  truly unavoidable, flag it explicitly in the evidence file and name the
  real fix.
- Never bend a test to pass. Failures are either pre-existing (prove it via
  a stash/HEAD baseline) or regressions (fix root cause or stop and report).

## Procedure
1. git fetch origin; ensure local branch is even with origin before starting.
2. Record BEFORE-state: package versions (npm ls --depth=0), npm audit
   output, full test verdict on the clean tree.
3. Bump deps to latest (majors included). Regenerate lockfile fresh
   (remove package-lock.json, npm install).
4. Typecheck/build + full test suite. Compare against BEFORE-state; any
   new failure is a regression. Investigate root cause before touching code.
5. npm audit must exit 0.
6. Commit (conventional message) and push ONLY when: tests no worse than
   baseline, audit exit 0, tree clean.

## Evidence contract
Commit agent/dep-refresh-YYYYMMDD.md containing: before/after table per
changed package, audit before/after, test verdict incl. pre-existing
failures with proof they pre-date the change, residual risks/overrides
kept and why.

## Acceptance protocol (verifier duties - NEVER trust a worker self-report)
- git fetch, then HEAD == origin on the working branch
- zero dirty tracked files
- re-run npm audit (expect exit 0)
- inspect the diff for loosened restrictions (audit config, skipped
  tests, downgraded pins)
- spot-check the evidence file exists and matches reality

## Repo-specific facts

### Commands
- Test: `npm test` (vitest run, `test/**/*.test.ts`). Typecheck: `npm run typecheck`
  (tsc --noEmit, strict, NodeNext, ES2022).
- Precommit gate (no git hooks are installed - run manually before push):
  `npm run precommit` = `tsc --noEmit && npm run test && npm audit --audit-level=moderate`.
- `agent/` is the evidence-file directory (gitignored - it never ships in the
  published package; the evidence file travels with the commit's working tree,
  so verify it BEFORE any `git clean`, or copy it out).

### Runtime & engine needs
- Node v22 (LTS), npm v9. No `engines` field or `.nvmrc`; nothing in the tree
  declares a minimum. TS 7.x + vitest 5 require a modern Node; v22 is what
  the maintainer runs. Peer deps `@earendil-works/pi-coding-agent >=0.74.0`,
  `pi-tui *`, `@sinclair/typebox *` are runtime peers of the Pi extension
  (host-provided), dev-installed here for tests.

### Overrides (package.json) and why they exist
- `postcss: 8.5.28` - transitive via vitest -> vite (vite 8.x). The override
  pins the audit-clean 8.5.28 so vite's postcss range resolves to it.
- `fast-uri: 3.1.8` - introduced in commit e0695d3 ("chore: update
  dependencies, fix npm audit vulns", Sep 2026) alongside the pi bump to 0.99.1
  and unbash 4->5. fast-uri is NOT in the current lockfile (pi 1.5.0 dropped
  that path); the override is now inert but kept as a belt-and-braces pin in
  case a future dependency reintroduces the vulnerable fast-uri line. If a
  fresh install + audit is green without it, removing it is a legitimate
  maintenance task - flag it in the evidence file.
- Known past advisories (already root-cause fixed, do NOT re-mask them):
  minimatch DoS GHSA-g3hv-75wg-m249 (fixed by pi 1.5.0 pulling minimatch
  11.0.3) and undici findings GHSA-4qv8-2p9j-2685 et al. (now undici 8.12.3).

### Known issues / gotchas
- `unbash` 5 -> 6 was API-compatible for this repo's usage (parse, Script,
  Command, Word, SyntaxNode, Assignment imports in src/discuss, src/write,
  src/find). unbash exposes `parts`/`value` on Word/Assignment as prototype
  getters - do not switch to plain property access (see src/find/
  crazy-find-detect.ts note).
- The `pi` manifest (`pi.extensions: ["./index.ts"]`) and root `skills/`
  channel belong to extension users. Never add maintainer-facing tooling
  there; keep it in `.pi/skills/`. NOTE: the repo's .gitignore has a bare
  `.pi/` rule, so this skill file is IGNORED by default - it must be
  force-added (`git add -f .pi/skills/repo-maintenance/SKILL.md`) or a
  narrower gitignore rule (e.g. `!.pi/skills/`) must be introduced. Without
  that, the file never reaches the remote and the repo is NOT self-sufficient.
- `npm audit --audit-level=moderate` is the audit gate (not `--audit-level=high`);
  keep it. The standing rule (AGENTS.md): no `audit: false`, no hand-edited
  package-lock.json, no node_modules patches.

### Test baseline (as of this writing, verify before starting)
- 8 test files under test/ (crazy-find-guard, discuss-config,
  discuss-input-directive, focus-guard, goal-loop, hook-ordering,
  write-bash-detect, write-config). All passing, audit exit 0, on the clean
  tree. Re-derive the baseline yourself on the clean tree before any change.
