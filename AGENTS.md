# Repository Guidelines & Memory: pi-focus-guard

## Feature Documentation Structure
- All new features follow `docs/feature-impl/<YYYYMMDD>-<feature-short-name>/`. See `docs/feature-impl/README.md` for conventions.

# Precommit

- Gate: `npm run precommit` = `tsc --noEmit && npm run test && npm audit --audit-level=moderate`. No git hooks are installed; this is the manual convention.

# Follow-ups

- (Resolved 2026-11-05) Dependency tree fully at latest and audit clean: after bumping `@earendil-works/pi-coding-agent` / `pi-tui` to 1.5.0, `@types/node` to 26.6.6, `vitest` to 5.1.0, and `unbash` 5 → 6 (API-compatible with this repo's usage), `npm audit --audit-level=moderate` reports 0 vulnerabilities. Pi 1.5.0 fixed the previous `minimatch@10.x` DoS (GHSA-g3hv-75wg-m249, now 11.0.3) and `undici@8.10.2` findings (GHSA-4qv8-2p9j-2685 et al., now 8.12.3). Re-run `npm audit --audit-level=moderate` on any future dependency or lockfile change.
- Standing rule for dependency work: do not suppress the audit (`audit: false`), hand-edit `package-lock.json`, or patch `node_modules` as a workaround.

# Maintenance

- Single source of truth for dependency-upgrade campaigns: `.pi/skills/repo-maintenance/SKILL.md` (procedure, acceptance protocol, repo-specific facts).
- Test command: `npm test` (vitest run). Gate before push: `npm run precommit` (typecheck + test + `npm audit --audit-level=moderate`).
- A fresh agent opening only this repo must be able to run a full upgrade campaign from that skill alone - keep it self-sufficient and current.
