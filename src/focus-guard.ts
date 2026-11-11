import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parse } from "unbash";
import type { Script } from "unbash";
import {
  getEffectivePolicy as getWriteEffectivePolicy,
  parseDirsArgList,
  parseIncrementalOps,
  applyIncrementalOps,
  resolveAllowedDirs,
  formatResolvedList,
  requireNonEmptyDirs,
  loadProjectSymlinkPolicy,
  getEffectiveSymlinkPolicy,
  WriteGuardConfigError,
  type EffectivePolicy as WriteEffectivePolicy,
  type SessionOverride,
  type SymlinkPolicy,
} from "./write/config.js";
import { canonicalizeTargetPath, isPathInside, realpathIfExists, resolveMaybeRelative, lexicalTargetPath, lexicalAllowedDirs, SymlinkResolutionError } from "./write/path-utils.js";
import { extractWriteTargets, isAlwaysSafe, type WriteFinding } from "./write/bash-detect.js";
import {
  getEffectivePolicy as getDiscussEffectivePolicy,
  type ActiveMode,
  type DiscussMode,
  type EffectivePolicy as DiscussEffectivePolicy,
} from "./discuss/config.js";
import { isBashCommandReadOnly } from "./discuss/is-readonly.js";
import { parseDiscussInputDirective } from "./discuss/input-directive.js";
import { detectCrazyFind } from "./find/crazy-find-detect.js";
import { formatCrazyFindBlockedReason, formatCrazyFindParseError } from "./find/format-deny.js";
import { registerGoalLoop } from "./goal/goal.js";
import * as os from "node:os";

const WRITE_PERSIST_TYPE = "write-guard";
const DISCUSS_PERSIST_TYPE = "discuss-mode";
const COMMIT_PERSIST_TYPE = "focus-commit-guard";
const CRAZY_FIND_PERSIST_TYPE = "focus-crazy-find-guard";

const WRITE_STATUS_KEY = "a2_write_guard";
const DISCUSS_STATUS_KEY = "a1_discuss";
export const COMMIT_GUARD_STATUS_KEY = "a3_commit_guard";

const GUARD_SYMBOL_OFF = "✍️";
const GUARD_SYMBOL_PROJECT = "🔰";
const GUARD_SYMBOL_RESTRICTED = "🛡️";

const DISCUSS_MODE_SYMBOLS: Record<DiscussMode, string> = {
  off: "✅",
  block: "🔒",
  read: "📖",
};

const COMMIT_GUARD_SYMBOL_OFF = "📝";
const COMMIT_GUARD_SYMBOL_ON = "🚫";

function policyIntro(source: string): string {
  return `This is a boundary the user set, not a technical failure — and not one to route around. A different tool, a shell redirect, or a temp path defeats it rather than solving anything. Writes are scoped to specific directories (set via: ${source}).`;
}
const POLICY_ALLOWLIST_LABEL = "Writes must stay under these directories:";
const POLICY_CLOSE =
  "If the work needs a path outside these, say what you were about to write and why it belongs there — that gives the user something to decide on, more than a request to widen the guard does.";


let writeSessionOverride: SessionOverride | null = null;
let activeWritePolicy: WriteEffectivePolicy | null = null;
let activeDiscussMode: ActiveMode = { mode: "off", explicit: false };
let commitGuardEnabled = false;
let crazyFindGuardEnabled = true; // default enabled

function buildDenyReason(detail: string, allowedDirs: string[], source: string): string {
  const allowlist = allowedDirs.map((d) => `  ${d}`).join("\n");
  return (
    `[WRITE DENIED — OUTSIDE APPROVED SCOPE]\n\n` +
    `Blocked action\n${detail}\n\n` +
    `Why guarded\n${policyIntro(source)}\n${POLICY_ALLOWLIST_LABEL}\n${allowlist}\n\n` +
    `Next step\n${POLICY_CLOSE}`
  );
}

function symlinkPolicyNote(p: SymlinkPolicy): string {
  return p === "lexical"
    ? "Symlink policy: lexical — in-tree symlinks are treated as transparent; a symlink may lead OUTSIDE the project (documented containment weakening)."
    : "Symlink policy: resolve — writes through symlinks are checked at their real destination.";
}

export function isToolAllowedByDiscussPolicy(toolName: string, policy: DiscussEffectivePolicy): boolean {
  if (!policy.enforce) return true;
  if (policy.mode === "block") return false;
  return !["write", "edit", "bash"].includes(toolName);
}

export function formatDiscussReadModeBlockedToolReason(toolName: string): string {
  return (
    `[TOOL CALL DENIED — DISCUSS READ-ONLY MODE]\n\n` +
    `Blocked action\n${toolName} will not execute.\n\n` +
    `Why guarded\nThe user chose read-only discuss mode to investigate and build shared understanding without making changes. Write and edit calls are blocked. Bash commands must be classified as read-only. All other tool calls may run.\n\n` +
    `Next step\nContinue with allowed inspection tools, or describe the action and ask the user to switch out of discuss mode.`
  );
}

export function formatDiscussBlockModeBlockedToolReason(toolName: string): string {
  return (
    `[TOOL CALL DENIED — DISCUSS BLOCK MODE]\n\n` +
    `Blocked action\n${toolName} will not execute.\n\n` +
    `Why guarded\nThe user chose block discuss mode to align on ideas, architecture, or goals before taking action. No tool calls may run.\n\n` +
    `Next step\nDescribe the action you would like to take and ask the user to switch out of discuss mode.`
  );
}

export function formatDiscussBlockedToolReason(toolName: string, policy: DiscussEffectivePolicy): string {
  if (!policy.enforce) return "";
  return policy.mode === "read"
    ? formatDiscussReadModeBlockedToolReason(toolName)
    : formatDiscussBlockModeBlockedToolReason(toolName);
}

export function formatCommitGuardBlockedReason(): string {
  return (
    `[COMMIT DENIED — REVIEW FIRST]\n\n` +
    `Blocked action\n\`git commit\` will not execute.\n\n` +
    `Why guarded\nThe user enabled commit guard because the collaboration is still in the finishing and review phase.\n\n` +
    `Next step\nFinish the collaborative work, review \`git diff\` together, and ask the user before creating a commit.`
  );
}

function commandContainsGitCommit(command: string): boolean {
  return command.includes("git commit");
}

export default function focusGuard(pi: ExtensionAPI) {
  pi.registerFlag("write-guard", {
    description: "Write-allowed dirs, comma-separated (e.g. ./docs,./openspec)",
    type: "string",
  });

  pi.registerFlag("write-guard-all", {
    description: "Start session with write guard disabled",
    type: "boolean",
  });

  pi.registerFlag("write-guard-off", {
    description: "Start session with write guard disabled",
    type: "boolean",
  });

  pi.registerFlag("write-guard-lexical", {
    description: "Treat in-tree symlinks as transparent (symlinkPolicy=lexical; documented containment weakening)",
    type: "boolean",
  });

  pi.registerFlag("dm-off", {
    description: "Start session with discuss mode disabled",
    type: "boolean",
  });

  pi.registerFlag("dm-read", {
    description: "Start session in discuss read-only mode (shortcut for --discuss-mode read)",
    type: "boolean",
  });

  pi.registerFlag("dm-block", {
    description: "Start session in discuss block mode (shortcut for --discuss-mode block)",
    type: "boolean",
  });

  pi.registerFlag("commit-guard", {
    description: "Start session with commit guard enabled",
    type: "boolean",
  });

  pi.registerFlag("commit-guard-on", {
    description: "Start session with commit guard enabled",
    type: "boolean",
  });

  pi.registerFlag("commit-guard-off", {
    description: "Start session with commit guard disabled",
    type: "boolean",
  });

  pi.registerFlag("crazy-find-guard", {
    description: "Start session with crazy-find guard enabled",
    type: "boolean",
  });

  pi.registerFlag("crazy-find-guard-on", {
    description: "Start session with crazy-find guard enabled",
    type: "boolean",
  });

  pi.registerFlag("crazy-find-guard-off", {
    description: "Start session with crazy-find guard disabled",
    type: "boolean",
  });

  function persistWriteOverride(): void {
    if (!writeSessionOverride) return;
    pi.appendEntry(WRITE_PERSIST_TYPE, writeSessionOverride);
  }

  async function reportWriteGuardConfigError(error: unknown, ctx: ExtensionContext, shutdown = false): Promise<boolean> {
    if (!(error instanceof WriteGuardConfigError)) return false;
    if (ctx.hasUI) ctx.ui.notify(error.message, "error");
    await pi.sendMessage(
      { customType: WRITE_PERSIST_TYPE, content: error.message, display: true },
      { triggerTurn: false },
    );
    if (shutdown) ctx.shutdown();
    return true;
  }

  function persistDiscussOverride(): void {
    pi.appendEntry(DISCUSS_PERSIST_TYPE, activeDiscussMode);
  }

  function persistCommitGuard(): void {
    pi.appendEntry(COMMIT_PERSIST_TYPE, { enabled: commitGuardEnabled });
  }

  async function updateWriteStatus(ctx: ExtensionContext): Promise<void> {
    if (!ctx.hasUI || !activeWritePolicy) return;
    const policy = activeWritePolicy;
    if (!policy.enforce) {
      ctx.ui.setStatus?.(WRITE_STATUS_KEY, GUARD_SYMBOL_OFF);
      return;
    }
    const resolved = policy.symlinkPolicy === "lexical"
      ? lexicalAllowedDirs(policy.dirs, ctx.cwd)
      : await resolveAllowedDirs(policy.dirs, ctx.cwd);
    const cwdReal = await realpathIfExists(ctx.cwd);
    const isProjectOnly = resolved.length === 1 && resolved[0] === cwdReal;
    ctx.ui.setStatus?.(WRITE_STATUS_KEY, isProjectOnly ? GUARD_SYMBOL_PROJECT : GUARD_SYMBOL_RESTRICTED);
  }

  function updateDiscussStatus(ctx: ExtensionContext, mode: DiscussMode): void {
    if (!ctx.hasUI) return;
    ctx.ui.setStatus?.(DISCUSS_STATUS_KEY, DISCUSS_MODE_SYMBOLS[mode]);
  }

  function updateCommitStatus(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    ctx.ui.setStatus?.(COMMIT_GUARD_STATUS_KEY, commitGuardEnabled ? COMMIT_GUARD_SYMBOL_ON : COMMIT_GUARD_SYMBOL_OFF);
  }

  function setDiscussMode(mode: DiscussMode): void {
    activeDiscussMode = { mode, explicit: true };
    persistDiscussOverride();
  }

  function discussModeMessage(mode: DiscussMode): string {
    if (mode === "off") return "Strict-Discuss mode ended by user.";
    if (mode === "block") return "Strict-Discuss mode started by user in BLOCK-mode. Let's align conceptually first. We are strictly stepping back from any tools to discuss ideas, architecture, or goals.";
    return "Strict-Discuss mode started by user in READ-ONLY-mode. Let's investigate together first. Write and edit calls are blocked. All other tools can help build shared understanding. Bash is permitted only when the guard classifies it as read-only.";
  }

  async function activateDiscussMode(
    mode: DiscussMode,
    ctx: ExtensionContext,
    delivery: "immediate" | "queued" = "immediate",
  ): Promise<void> {
    setDiscussMode(mode);
    updateDiscussStatus(ctx, mode);

    if (ctx.hasUI) {
      if (mode === "off") {
        ctx.ui.notify("Discuss mode disabled for this session.", "info");
      } else if (mode === "block") {
        ctx.ui.notify("Discuss mode set to BLOCK for this session. All tool calls will be blocked.", "info");
      } else {
        ctx.ui.notify("Discuss mode set to READ-ONLY for this session. Write and edit calls are blocked; bash commands must be read-only.", "info");
      }
    }

    await pi.sendMessage(
      { customType: DISCUSS_PERSIST_TYPE, content: discussModeMessage(mode), display: true },
      delivery === "queued" ? { triggerTurn: false, deliverAs: "steer" } : { triggerTurn: false },
    );
  }

  async function setCommitGuard(enabled: boolean, ctx: ExtensionContext): Promise<void> {
    commitGuardEnabled = enabled;
    persistCommitGuard();
    updateCommitStatus(ctx);
    if (!ctx.hasUI) return;
    const content = enabled
      ? "Commit guard enabled — git commit is blocked until collaborative finishing and git diff review are complete."
      : "Commit guard disabled — git commit is no longer blocked by focus guard.";
    ctx.ui.notify(content, "info");
    await pi.sendMessage(
      { customType: COMMIT_PERSIST_TYPE, content, display: true },
      { triggerTurn: false },
    );
  }

  pi.registerCommand("focus-write-guard", {
    description: "Set write allowlist. E.g.: /focus-write-guard docs,openspec",
    handler: async (args, ctx) => {
      const argsTrimmed = (args ?? "").trim();

      if (!argsTrimmed) {
        if (!ctx.hasUI || !activeWritePolicy) return;
        const policy = activeWritePolicy;
        if (!policy.enforce) {
          ctx.ui.notify(`Write guard is not enforcing (source: ${policy.source}).`, "info");
          return;
        }
        const resolved = await resolveAllowedDirs(policy.dirs, ctx.cwd);
        ctx.ui.notify(`Write guard enforcing (source: ${policy.source}).\n${symlinkPolicyNote(policy.symlinkPolicy)}\nAllowed under:\n${formatResolvedList(resolved)}\n\nTreat denied writes as policy boundaries, not technical failures to route around.`, "info");
        return;
      }

      let ops: ReturnType<typeof parseIncrementalOps>;
      try {
        ops = parseIncrementalOps(argsTrimmed);
      } catch (error) {
        if (await reportWriteGuardConfigError(error, ctx)) return;
        throw error;
      }
      if (ops !== null) {
        const base = activeWritePolicy?.enforce ? activeWritePolicy.dirs : [];
        const { dirs: newDirs, removedMissing } = await applyIncrementalOps(base, ops, ctx.cwd);

        if (newDirs.length === 0 && base.length > 0) {
          // Disallow the last removal — list unchanged.
          if (ctx.hasUI) {
            ctx.ui.notify(
              "That would empty the allowlist. The list is unchanged.\n"
                + "• disable the guard entirely  →  /focus-write-guard-all\n"
                + "• set a new list              →  /focus-write-guard <dirs>",
              "warning",
            );
          }
          return;
        }

        if (newDirs.length === 0) {
          // Base was empty — nothing to remove (or nothing matching anywhere).
          if (ctx.hasUI) {
            ctx.ui.notify(
              removedMissing.length > 0
                ? `Not in the allowlist / nothing to remove: ${removedMissing.join(", ")}`
                : "Not in the allowlist / nothing to remove.",
              "info",
            );
          }
          return;
        }

        if (removedMissing.length > 0 && newDirs.length === base.length && newDirs.every((d, i) => d === base[i])) {
          // No effective change: everything removed was missing and nothing was added.
          if (ctx.hasUI) {
            ctx.ui.notify(
              `Not in the allowlist / nothing to remove: ${removedMissing.join(", ")}`,
              "info",
            );
          }
          return;
        }

        const inheritedSymlinkPolicy = activeWritePolicy?.symlinkPolicy ?? "resolve";
        try {
          writeSessionOverride = { mode: "allow", dirs: requireNonEmptyDirs(newDirs, "command") };
          activeWritePolicy = { enforce: true, source: "session", dirs: writeSessionOverride.dirs, symlinkPolicy: inheritedSymlinkPolicy };
        } catch (error) {
          if (await reportWriteGuardConfigError(error, ctx)) return;
          throw error;
        }
        persistWriteOverride();
        await updateWriteStatus(ctx);
        if (ctx.hasUI) {
          const resolved = await resolveAllowedDirs(newDirs, ctx.cwd);
          const list = formatResolvedList(resolved);
          const notRemovedNote = removedMissing.length > 0 ? `\nNot removed (not in allowlist): ${removedMissing.join(", ")}` : "";
          ctx.ui.notify(`Write guard updated for this session.\nAllowed under:\n${list}${notRemovedNote}\n\nTreat denied writes as policy boundaries, not technical failures to route around.`, "info");
          await pi.sendMessage(
            { customType: WRITE_PERSIST_TYPE, content: `Write guard updated for this session.\nAllowed under:\n${list}${notRemovedNote}\n\nTreat denied writes as policy boundaries, not technical failures to route around.`, display: true },
            { triggerTurn: false },
          );
        }
        return;
      }

      const dirs = parseDirsArgList(argsTrimmed);
      const inheritedSymlinkPolicy = activeWritePolicy?.symlinkPolicy ?? "resolve";
      try {
        writeSessionOverride = { mode: "allow", dirs: requireNonEmptyDirs(dirs, "command") };
        activeWritePolicy = { enforce: true, source: "session", dirs: writeSessionOverride.dirs, symlinkPolicy: inheritedSymlinkPolicy };
      } catch (error) {
        if (await reportWriteGuardConfigError(error, ctx)) return;
        throw error;
      }
      persistWriteOverride();
      await updateWriteStatus(ctx);
      if (ctx.hasUI) {
        const resolved = await resolveAllowedDirs(dirs, ctx.cwd);
        const list = formatResolvedList(resolved);
        ctx.ui.notify(`Write guard set for this session.\nAllowed under:\n${list}\n\nTreat denied writes as policy boundaries, not technical failures to route around.`, "info");
        await pi.sendMessage(
          { customType: WRITE_PERSIST_TYPE, content: `Write guard set for this session.\nAllowed under:\n${list}\n\nTreat denied writes as policy boundaries, not technical failures to route around.`, display: true },
          { triggerTurn: false },
        );
      }
    },
  });

  pi.registerCommand("focus-write-guard-all", {
    description: "Disable write restrictions (same as /focus-write-guard all)",
    handler: async (_args, ctx) => {
      const inheritedSymlinkPolicy = activeWritePolicy?.symlinkPolicy ?? "resolve";
      writeSessionOverride = { mode: "off" };
      activeWritePolicy = { enforce: false, source: "session(off)", dirs: null, symlinkPolicy: inheritedSymlinkPolicy };
      persistWriteOverride();
      await updateWriteStatus(ctx);
      if (ctx.hasUI) {
        ctx.ui.notify("Write guard disabled — no write restrictions for this session.", "info");
        await pi.sendMessage(
          { customType: WRITE_PERSIST_TYPE, content: "Write guard disabled — no write restrictions for this session.", display: true },
          { triggerTurn: false },
        );
      }
    },
  });

  pi.registerCommand("focus-discuss", {
    description: "Show or set discussion mode. Usage: /focus-discuss off | block | read",
    handler: async (args, ctx) => {
      const argsTrimmed = (args ?? "").trim().toLowerCase();

      if (!argsTrimmed) {
        if (!ctx.hasUI) return;
        const policy = getDiscussEffectivePolicy(activeDiscussMode);
        if (!policy.enforce) {
          ctx.ui.notify(`Discuss mode is OFF .`, "info");
          return;
        }
        if (policy.mode === "read") {
          ctx.ui.notify("Discuss mode is READ-ONLY. Write and edit calls are blocked; bash commands must be read-only.", "info");
          return;
        }
        ctx.ui.notify(`Discuss mode is BLOCK . All tool calls are blocked.`, "info");
        return;
      }

      if (argsTrimmed === "off" || argsTrimmed === "disable") {
        await activateDiscussMode("off", ctx);
        return;
      }

      if (argsTrimmed === "block" || argsTrimmed === "on" || argsTrimmed === "enable") {
        await activateDiscussMode("block", ctx);
        return;
      }

      if (argsTrimmed === "read" || argsTrimmed === "readonly" || argsTrimmed === "read-only") {
        await activateDiscussMode("read", ctx);
        return;
      }

      if (ctx.hasUI) {
        ctx.ui.notify(`Unknown argument: "${args}". Use: off | block | read`, "warning");
      }
    },
  });

  pi.registerCommand("focus-discuss-off", {
    description: "Disable discuss mode (allow all tools). Shortcut for /focus-discuss off",
    handler: async (_args, ctx) => {
      await activateDiscussMode("off", ctx);
    },
  });

  pi.registerCommand("focus-discuss-read", {
    description: "Conservative read-only mode. Shortcut for /focus-discuss read",
    handler: async (_args, ctx) => {
      await activateDiscussMode("read", ctx);
    },
  });

  pi.registerCommand("focus-discuss-block", {
    description: "Block all tool calls (full discuss mode). Shortcut for /focus-discuss block",
    handler: async (_args, ctx) => {
      await activateDiscussMode("block", ctx);
    },
  });

  const deferredFollowUps: Array<{ mode?: DiscussMode }> = [];

  pi.on("input", async (event, ctx) => {
    if (event.source === "extension") return { action: "continue" };

    const parsed = parseDiscussInputDirective(event.text);
    if ("multiple" in parsed) {
      if (event.streamingBehavior === "followUp") deferredFollowUps.push({});
      if (ctx.hasUI) {
        ctx.ui.notify("Multiple discuss-mode directives found. Use only one of -do:, -db:, or -dr:.", "warning");
      }
      return { action: "continue" };
    }

    if (!("mode" in parsed)) {
      if (event.streamingBehavior === "followUp") deferredFollowUps.push({});
      return { action: "continue" };
    }

    if (event.streamingBehavior === "followUp") {
      deferredFollowUps.push({ mode: parsed.mode });
    } else {
      await activateDiscussMode(parsed.mode, ctx);
    }
    if (!parsed.text.trim()) return { action: "handled" };

    return { action: "transform", text: parsed.text, images: event.images };
  });

  pi.on("message_start", async (event, ctx) => {
    if (event.message.role !== "user" || deferredFollowUps.length === 0) return;

    const deferred = deferredFollowUps.shift();
    if (deferred?.mode) await activateDiscussMode(deferred.mode, ctx, "queued");
  });

  pi.on("agent_settled", () => {
    deferredFollowUps.length = 0;
  });

  pi.on("session_shutdown", () => {
    deferredFollowUps.length = 0;
  });

  pi.registerCommand("focus-commit-guard", {
    description: "Show commit guard status",
    handler: async (_args, ctx) => {
      updateCommitStatus(ctx);
      if (!ctx.hasUI) return;
      ctx.ui.notify(commitGuardEnabled ? "Commit guard is ON — git commit is blocked until review." : "Commit guard is OFF — git commit is not blocked by focus guard.", "info");
    },
  });

  pi.registerCommand("focus-commit-guard-on", {
    description: "Block git commit bash commands until collaborative review is complete",
    handler: async (_args, ctx) => {
      await setCommitGuard(true, ctx);
    },
  });

  pi.registerCommand("focus-commit-guard-off", {
    description: "Allow git commit bash commands again",
    handler: async (_args, ctx) => {
      await setCommitGuard(false, ctx);
    },
  });

  pi.registerCommand("focus-crazy-find-guard", {
    description: "Show crazy-find guard status",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      ctx.ui.notify(
        crazyFindGuardEnabled
          ? "Crazy-find guard is ON — find / and find ~ are blocked."
          : "Crazy-find guard is OFF — unrestricted find commands are allowed.",
        "info",
      );
    },
  });

  pi.registerCommand("focus-crazy-find-guard-on", {
    description: "Enable crazy-find guard (block find on / and ~)",
    handler: async (_args, ctx) => {
      crazyFindGuardEnabled = true;
      pi.appendEntry(CRAZY_FIND_PERSIST_TYPE, { enabled: true });
      if (ctx.hasUI) {
        ctx.ui.notify("Crazy-find guard enabled — find / and find ~ are blocked.", "info");
      }
    },
  });

  pi.registerCommand("focus-crazy-find-guard-off", {
    description: "Disable crazy-find guard (allow find on / and ~)",
    handler: async (_args, ctx) => {
      crazyFindGuardEnabled = false;
      pi.appendEntry(CRAZY_FIND_PERSIST_TYPE, { enabled: false });
      if (ctx.hasUI) {
        ctx.ui.notify("Crazy-find guard disabled — unrestricted find commands are allowed.", "info");
      }
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    deferredFollowUps.length = 0;
    activeWritePolicy = null;
    writeSessionOverride = null;
    const entries = ctx.sessionManager.getEntries();

    const lastWrite = entries
      .filter((e: { type: string; customType?: string }) => e.type === "custom" && e.customType === WRITE_PERSIST_TYPE)
      .pop() as { data?: SessionOverride } | undefined;
    if (lastWrite?.data) {
      writeSessionOverride = lastWrite.data;
    }

    const writeOff = pi.getFlag("write-guard-off") || pi.getFlag("write-guard-all");
    if (writeOff) {
      writeSessionOverride = { mode: "off" };
      activeWritePolicy = { enforce: false, source: "session(off)", dirs: null, symlinkPolicy: "resolve" };
      persistWriteOverride();
      if (ctx.hasUI) {
        await pi.sendMessage(
          { customType: WRITE_PERSIST_TYPE, content: "Write guard disabled by startup flag — no write restrictions for this session.", display: true },
          { triggerTurn: false },
        );
      }
    }

    const dmOff = pi.getFlag("dm-off");
    const dmBlock = pi.getFlag("dm-block");
    const dmRead = pi.getFlag("dm-read");
    if (dmOff) {
      setDiscussMode("off");
      updateDiscussStatus(ctx, "off");
      if (ctx.hasUI) {
        await pi.sendMessage(
          { customType: DISCUSS_PERSIST_TYPE, content: "Strict-Discuss mode disabled by startup flag.", display: true },
          { triggerTurn: false },
        );
      }
    } else if (dmBlock) {
      setDiscussMode("block");
      updateDiscussStatus(ctx, "block");
      if (ctx.hasUI) {
        await pi.sendMessage(
          { customType: DISCUSS_PERSIST_TYPE, content: "Strict-Discuss mode started by user in BLOCK-mode (via --dm-block). Let's align conceptually first. We are strictly stepping back from any tools to discuss ideas, architecture, or goals.", display: true },
          { triggerTurn: false },
        );
      }
    } else if (dmRead) {
      setDiscussMode("read");
      updateDiscussStatus(ctx, "read");
      if (ctx.hasUI) {
        await pi.sendMessage(
          { customType: DISCUSS_PERSIST_TYPE, content: "Strict-Discuss mode started by user in READ-ONLY-mode (via --dm-read). Let's investigate together first. Write and edit calls are blocked. All other tools can help build shared understanding. Bash is permitted only when the guard classifies it as read-only.", display: true },
          { triggerTurn: false },
        );
      }
    } else {
      const lastDiscuss = entries
        .filter((e: { type: string; customType?: string }) => e.type === "custom" && e.customType === DISCUSS_PERSIST_TYPE)
        .pop() as { data?: ActiveMode } | undefined;
      if (lastDiscuss?.data) {
        activeDiscussMode = lastDiscuss.data;
      }
    }

    const commitOff = pi.getFlag("commit-guard-off");
    const commitOn = pi.getFlag("commit-guard") || pi.getFlag("commit-guard-on");
    const lastCommit = entries
      .filter((e: { type: string; customType?: string }) => e.type === "custom" && e.customType === COMMIT_PERSIST_TYPE)
      .pop() as { data?: { enabled?: boolean } } | undefined;
    if (commitOff) {
      commitGuardEnabled = false;
      persistCommitGuard();
      if (ctx.hasUI) {
        await pi.sendMessage(
          { customType: COMMIT_PERSIST_TYPE, content: "Commit guard disabled by startup flag — git commit is not blocked by focus guard.", display: true },
          { triggerTurn: false },
        );
      }
    } else if (commitOn) {
      commitGuardEnabled = true;
      persistCommitGuard();
      if (ctx.hasUI) {
        await pi.sendMessage(
          { customType: COMMIT_PERSIST_TYPE, content: "Commit guard enabled by startup flag — git commit is blocked until collaborative review is complete.", display: true },
          { triggerTurn: false },
        );
      }
    } else if (lastCommit?.data) {
      commitGuardEnabled = lastCommit.data.enabled === true;
    }

    updateDiscussStatus(ctx, activeDiscussMode.mode);
    try {
      const settingsPolicy = await loadProjectSymlinkPolicy(ctx.cwd);
      const symlinkPolicy = getEffectiveSymlinkPolicy(Boolean(pi.getFlag("write-guard-lexical")), process.env.PI_WRITE_GUARD_SYMLINK_POLICY, settingsPolicy);
      activeWritePolicy = await getWriteEffectivePolicy(pi.getFlag("write-guard"), writeSessionOverride, ctx.cwd, symlinkPolicy);
      await updateWriteStatus(ctx);
    } catch (error) {
      activeWritePolicy = null;
      if (!(await reportWriteGuardConfigError(error, ctx, true))) throw error;
      return;
    }
    if (ctx.hasUI && lastWrite?.data?.mode === "allow" && activeWritePolicy.enforce && activeWritePolicy.source === "session") {
      const resolved = await resolveAllowedDirs(activeWritePolicy.dirs, ctx.cwd);
      const list = formatResolvedList(resolved);
      await pi.sendMessage(
        { customType: WRITE_PERSIST_TYPE, content: `Write guard set for this session.\n${symlinkPolicyNote(activeWritePolicy.symlinkPolicy)}\nAllowed under:\n${list}\n\nTreat denied writes as policy boundaries, not technical failures to route around.`, display: true },
        { triggerTurn: false },
      );
    }
    // --- Crazy-find guard restoration ---
    const cfOff = pi.getFlag("crazy-find-guard-off");
    const cfOn = pi.getFlag("crazy-find-guard") || pi.getFlag("crazy-find-guard-on");
    const lastCf = entries
      .filter((e: { type: string; customType?: string }) => e.type === "custom" && e.customType === CRAZY_FIND_PERSIST_TYPE)
      .pop() as { data?: { enabled?: boolean } } | undefined;
    if (cfOff) {
      crazyFindGuardEnabled = false;
      pi.appendEntry(CRAZY_FIND_PERSIST_TYPE, { enabled: false });
    } else if (cfOn) {
      crazyFindGuardEnabled = true;
      pi.appendEntry(CRAZY_FIND_PERSIST_TYPE, { enabled: true });
    } else if (lastCf?.data) {
      crazyFindGuardEnabled = lastCf.data.enabled === true;
      // Do NOT persist on default-fresh (no lastCf)
    } else {
      crazyFindGuardEnabled = true; // default ON, do NOT persist
    }

    updateCommitStatus(ctx);
  });

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName === "bash") {
      const rawCommand = (event.input as { command?: unknown }).command;
      const bashCommand = typeof rawCommand === "string" ? rawCommand.trim() : "";

      if (crazyFindGuardEnabled && bashCommand && bashCommand.includes("find")) {
        try {
          const findings = detectCrazyFind(bashCommand, ctx.cwd, os.homedir());
          if (findings.length > 0) {
            return { block: true, reason: formatCrazyFindBlockedReason(findings) };
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { block: true, reason: formatCrazyFindParseError(msg) };
        }
      }

      if (commitGuardEnabled && bashCommand && commandContainsGitCommit(bashCommand)) {
        return { block: true, reason: formatCommitGuardBlockedReason() };
      }
    }

    const discussPolicy = getDiscussEffectivePolicy(activeDiscussMode);
    if (!isToolAllowedByDiscussPolicy(event.toolName, discussPolicy)) {
      if (discussPolicy.mode === "read" && event.toolName === "bash") {
        const rawCommand = (event.input as { command?: unknown }).command;
        if (typeof rawCommand === "string" && rawCommand.trim()) {
          if (isBashCommandReadOnly(rawCommand.trim())) {
            return undefined;
          }
          return { block: true, reason: formatDiscussBlockedToolReason(event.toolName, discussPolicy) };
        }
      }

      return { block: true, reason: formatDiscussBlockedToolReason(event.toolName, discussPolicy) };
    }

    if (!["write", "edit", "bash"].includes(event.toolName)) return undefined;

    const policy = activeWritePolicy;
    if (!policy) return { block: true, reason: "Write guard policy was not activated; start or reload the session before writing." };
    if (!policy.enforce) return undefined;

    if (event.toolName === "write" || event.toolName === "edit") {
      const targetPathRaw = (event.input as { path?: unknown }).path;
      if (typeof targetPathRaw !== "string" || !targetPathRaw.trim()) {
        return { block: true, reason: `Invalid path argument for ${event.toolName}` };
      }

      const absTarget = resolveMaybeRelative(targetPathRaw, ctx.cwd);
      let canonicalTarget: string;
      let resolvedAllowed: string[];
      if (policy.symlinkPolicy === "lexical") {
        canonicalTarget = lexicalTargetPath(absTarget);
        resolvedAllowed = lexicalAllowedDirs(policy.dirs, ctx.cwd);
      } else {
        try {
          canonicalTarget = await canonicalizeTargetPath(absTarget);
        } catch (error) {
          if (error instanceof SymlinkResolutionError) {
            const reason = buildDenyReason(
              `Write operation to '${targetPathRaw}' is outside the allowed directories.\nIt could not be resolved because a symlink chain could not be resolved (loop or unreadable link), so the write is denied.`,
              await resolveAllowedDirs(policy.dirs, ctx.cwd),
              policy.source,
            );
            return { block: true, reason };
          }
          throw error;
        }
        resolvedAllowed = await resolveAllowedDirs(policy.dirs, ctx.cwd);
      }
      const ok = resolvedAllowed.some((dir) => isPathInside(canonicalTarget, dir));
      if (ok) return undefined;

      const detailLines = [`Write operation to '${targetPathRaw}' is outside the allowed directories.`];
      if (policy.symlinkPolicy === "resolve" && canonicalTarget !== absTarget) {
        detailLines.push(`It resolves via symlink to '${canonicalTarget}'.`);
      }
      const reason = buildDenyReason(detailLines.join("\n"), resolvedAllowed, policy.source);
      return { block: true, reason };
    }

    const rawCommand = (event.input as { command?: unknown }).command;
    if (typeof rawCommand !== "string" || !rawCommand.trim()) {
      return { block: true, reason: "Invalid command argument" };
    }

    const command = rawCommand.trim();

    let ast: Script;
    try {
      ast = parse(command);
    } catch (err) {
      return { block: true, reason: `Bash parse error: ${err instanceof Error ? err.message : String(err)}. The command was not run because of a parser limitation, not a policy decision; rephrase the command and retry.` };
    }

    let findings: WriteFinding[];
    try {
      findings = extractWriteTargets(ast);
    } catch (err) {
      return { block: true, reason: `AST analysis error: ${err instanceof Error ? err.message : String(err)}. The command was not run because of an analysis limitation, not a policy decision; rephrase the command and retry.` };
    }

    if (findings.length === 0) return undefined;

    const resolvedAllowed = policy.symlinkPolicy === "lexical"
      ? lexicalAllowedDirs(policy.dirs, ctx.cwd)
      : await resolveAllowedDirs(policy.dirs, ctx.cwd);
    const blocked: string[] = [];
    for (const finding of findings) {
      if (isAlwaysSafe(finding.path)) continue;
      if (finding.path === "__dynamic__") {
        blocked.push("dynamic path (unresolvable)");
        continue;
      }

      const absTarget = resolveMaybeRelative(finding.path, ctx.cwd);
      let canonicalTarget: string;
      if (policy.symlinkPolicy === "lexical") {
        canonicalTarget = lexicalTargetPath(absTarget);
      } else {
        try {
          canonicalTarget = await canonicalizeTargetPath(absTarget);
        } catch (error) {
          if (error instanceof SymlinkResolutionError) {
            const sourceLabel = finding.source === "redirect" ? "redirect" : `${finding.commandName} command`;
            blocked.push(`${finding.path} (${sourceLabel}; symlink chain could not be resolved)`);
            continue;
          }
          throw error;
        }
      }
      const allowed = resolvedAllowed.some((dir) => isPathInside(canonicalTarget, dir));
      if (!allowed) {
        const sourceLabel = finding.source === "redirect" ? "redirect" : `${finding.commandName} command`;
        blocked.push(`${finding.path} (${sourceLabel})`);
        if (policy.symlinkPolicy === "resolve" && canonicalTarget !== absTarget) {
          blocked.push(`    → resolves via symlink to '${canonicalTarget}'`);
        }
      }
    }

    if (blocked.length > 0) {
      const blockedList = blocked.map(p => "  " + p).join("\n");
      const reason = buildDenyReason(
        `The bash command writes to:\n${blockedList}`,
        resolvedAllowed,
        policy.source,
      );
      return { block: true, reason };
    }

    return undefined;
  });

  // Goal-loop (last: existing tests index handlers by registration order).
  registerGoalLoop(pi);
}
