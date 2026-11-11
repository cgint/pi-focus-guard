import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fsPromises } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import focusGuard, {
  COMMIT_GUARD_STATUS_KEY,
  formatCommitGuardBlockedReason,
} from "../src/focus-guard.js";

function createPiMock() {
  const commands = new Map<string, { description: string; handler: (args: string, ctx: any) => Promise<void> }>();
  const callbacks: Record<string, Function[]> = {};
  const flags: Record<string, unknown> = {};
  const entries: Array<{ type: string; data: unknown }> = [];
  const messages: Array<{ msg: any; opts: any }> = [];

  return {
    registerFlag: vi.fn((name: string) => {
      flags[name] = flags[name];
    }),
    registerCommand: vi.fn((name: string, options: { description: string; handler: (args: string, ctx: any) => Promise<void> }) => {
      commands.set(name, options);
    }),
    getFlag: vi.fn((name: string) => flags[name]),
    appendEntry: vi.fn((type: string, data: unknown) => entries.push({ type, data })),
    sendMessage: vi.fn((msg: any, opts: any) => {
      messages.push({ msg, opts });
      return Promise.resolve();
    }),
    on: vi.fn((event: string, handler: Function) => {
      callbacks[event] ??= [];
      callbacks[event].push(handler);
    }),
    _commands: commands,
    _callbacks: callbacks,
    _entries: entries,
    _messages: messages,
    _setFlag(name: string, value: unknown) {
      flags[name] = value;
    },
  } as any;
}

function createCtx(overrides: Partial<any> = {}) {
  return {
    hasUI: true,
    cwd: "/project",
    ui: {
      notify: vi.fn(),
      setStatus: vi.fn(),
    },
    sessionManager: {
      getEntries: vi.fn().mockReturnValue([]),
    },
    shutdown: vi.fn(),
    ...overrides,
  };
}

async function invoke(pi: any, name: string, args = "", ctx = createCtx()) {
  const command = pi._commands.get(name);
  if (!command) throw new Error(`Command not registered: ${name}`);
  await command.handler(args, ctx);
  return ctx;
}

describe("focus command surface", () => {
  let pi: any;

  beforeEach(() => {
    pi = createPiMock();
    focusGuard(pi);
  });

  it("registers only focus-prefixed user commands", () => {
    expect([...pi._commands.keys()].sort()).toEqual([
      "focus-commit-guard",
      "focus-commit-guard-off",
      "focus-commit-guard-on",
      "focus-crazy-find-guard",
      "focus-crazy-find-guard-off",
      "focus-crazy-find-guard-on",
      "focus-discuss",
      "focus-discuss-block",
      "focus-discuss-off",
      "focus-discuss-read",
      "focus-goal",
      "focus-goal-end",
      "focus-goal-start",
      "focus-goal-start-submit",
      "focus-goal-suggest",
      "focus-write-guard",
      "focus-write-guard-all",
    ]);
  });

  it("registers legacy flags for parity", () => {
    expect(pi.registerFlag).toHaveBeenCalledWith("write-guard", expect.objectContaining({ type: "string" }));
    expect(pi.registerFlag).toHaveBeenCalledWith("write-guard-all", expect.objectContaining({ type: "boolean" }));
    expect(pi.registerFlag).toHaveBeenCalledWith("write-guard-off", expect.objectContaining({ type: "boolean" }));
    expect(pi.registerFlag).toHaveBeenCalledWith("dm-off", expect.objectContaining({ type: "boolean" }));
    expect(pi.registerFlag).toHaveBeenCalledWith("dm-read", expect.objectContaining({ type: "boolean" }));
    expect(pi.registerFlag).toHaveBeenCalledWith("dm-block", expect.objectContaining({ type: "boolean" }));
    expect(pi.registerFlag).toHaveBeenCalledWith("commit-guard", expect.objectContaining({ type: "boolean" }));
    expect(pi.registerFlag).toHaveBeenCalledWith("commit-guard-on", expect.objectContaining({ type: "boolean" }));
    expect(pi.registerFlag).toHaveBeenCalledWith("commit-guard-off", expect.objectContaining({ type: "boolean" }));
    expect(pi.registerFlag).toHaveBeenCalledWith("crazy-find-guard", expect.objectContaining({ type: "boolean" }));
    expect(pi.registerFlag).toHaveBeenCalledWith("crazy-find-guard-on", expect.objectContaining({ type: "boolean" }));
    expect(pi.registerFlag).toHaveBeenCalledWith("crazy-find-guard-off", expect.objectContaining({ type: "boolean" }));
  });
});

describe("startup flags", () => {
  let pi: any;

  beforeEach(() => {
    pi = createPiMock();
    focusGuard(pi);
  });

  async function sessionStart(ctx = createCtx()) {
    await pi._callbacks.session_start[0]({}, ctx);
    return ctx;
  }

  it("reports an invalid empty --write-guard value at startup and shuts down", async () => {
    pi._setFlag("write-guard", "");
    const ctx = await sessionStart();

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "Write guard configuration is invalid: --write-guard must name at least one directory. Give at least one directory, or use read-only discuss mode if you intend to forbid all writes.",
      "error",
    );
    expect(ctx.shutdown).toHaveBeenCalledOnce();
  });

  it("shuts down when a persisted allowlist is empty", async () => {
    const ctx = await sessionStart(createCtx({
      sessionManager: {
        getEntries: vi.fn().mockReturnValue([
          { type: "custom", customType: "write-guard", data: { mode: "allow", dirs: [] } },
        ]),
      },
    }));

    expect(ctx.shutdown).toHaveBeenCalledOnce();
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("the session override"), "error");
    expect(pi._messages.some((message: any) => message.msg.content.includes("Allowed under:"))).toBe(false);
  });

  it("clears a previously active policy when a later startup fails", async () => {
    pi._setFlag("write-guard", "docs");
    await sessionStart();
    pi._setFlag("write-guard", "");
    const failedCtx = await sessionStart();

    const result = await pi._callbacks.tool_call[0](
      { toolName: "write", input: { path: "./docs/file.txt", content: "data" } },
      failedCtx,
    );
    expect(failedCtx.shutdown).toHaveBeenCalledOnce();
    expect(result).toEqual(expect.objectContaining({ block: true, reason: expect.stringContaining("not activated") }));
  });

  it("shows the activated policy without rereading a mutated source", async () => {
    pi._setFlag("write-guard", "docs");
    await sessionStart();
    pi._setFlag("write-guard", "");
    const ctx = await invoke(pi, "focus-write-guard", "", createCtx());

    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("source: flag"), "info");
    expect(ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("invalid"), "error");
    await expect(pi._callbacks.tool_call[0](
      { toolName: "write", input: { path: "/outside/file.txt", content: "data" } },
      ctx,
    )).resolves.toEqual(expect.objectContaining({ block: true }));
  });

  it("uses the policy activated at session start rather than rereading settings on tool calls", async () => {
    await invoke(pi, "focus-write-guard-all", "", createCtx({ hasUI: false }));
    const ctx = await sessionStart();
    pi._setFlag("write-guard", "");

    const result = await pi._callbacks.tool_call[0](
      { toolName: "write", input: { path: "/project/file.txt", content: "data" } },
      ctx,
    );

    expect(result).toBeUndefined();
    expect(ctx.shutdown).not.toHaveBeenCalled();
  });

  it("starts discuss mode off with --dm-off even when a persisted mode exists", async () => {
    pi._setFlag("dm-off", true);
    const ctx = await sessionStart(createCtx({
      sessionManager: {
        getEntries: vi.fn().mockReturnValue([
          { type: "custom", customType: "discuss-mode", data: { mode: "block", explicit: true } },
        ]),
      },
    }));

    expect(ctx.ui.setStatus).toHaveBeenCalledWith("a1_discuss", "✅");
  });

  it("T1: restores off from persisted off-tombstone on session_start", async () => {
    const ctx = await sessionStart(createCtx({
      sessionManager: {
        getEntries: vi.fn().mockReturnValue([
          { type: "custom", customType: "discuss-mode", data: { mode: "read", explicit: true } },
          { type: "custom", customType: "discuss-mode", data: { mode: "off", explicit: true } },
        ]),
      },
    }));

    expect(ctx.ui.setStatus).toHaveBeenCalledWith("a1_discuss", "✅");
  });

  it("T2: restores read from last persisted read entry", async () => {
    const ctx = await sessionStart(createCtx({
      sessionManager: {
        getEntries: vi.fn().mockReturnValue([
          { type: "custom", customType: "discuss-mode", data: { mode: "read", explicit: true } },
        ]),
      },
    }));

    expect(ctx.ui.setStatus).toHaveBeenCalledWith("a1_discuss", "📖");
  });

  it("T3: --dm-off flag overrides persisted read and persists off-tombstone", async () => {
    pi._setFlag("dm-off", true);
    const ctx = await sessionStart(createCtx({
      sessionManager: {
        getEntries: vi.fn().mockReturnValue([
          { type: "custom", customType: "discuss-mode", data: { mode: "read", explicit: true } },
        ]),
      },
    }));

    expect(ctx.ui.setStatus).toHaveBeenCalledWith("a1_discuss", "✅");
    expect(pi.appendEntry).toHaveBeenCalledWith("discuss-mode", { mode: "off", explicit: true });
  });

  it("T3b: fresh --dm-off with no prior entries persists exactly one off-tombstone", async () => {
    pi._setFlag("dm-off", true);
    const ctx = await sessionStart(createCtx({
      sessionManager: {
        getEntries: vi.fn().mockReturnValue([]),
      },
    }));

    expect(ctx.ui.setStatus).toHaveBeenCalledWith("a1_discuss", "✅");
    const offEntries = pi._entries.filter(
      (e: any) => e.type === "discuss-mode" && e.data?.mode === "off",
    );
    expect(offEntries).toHaveLength(1);
  });

  it("T9: fresh session with no entries and no flags defaults to off without persisting", async () => {
    const ctx = await sessionStart(createCtx({
      sessionManager: {
        getEntries: vi.fn().mockReturnValue([]),
      },
    }));

    expect(ctx.ui.setStatus).toHaveBeenCalledWith("a1_discuss", "✅");
    const discussEntries = pi._entries.filter(
      (e: any) => e.type === "discuss-mode",
    );
    expect(discussEntries).toHaveLength(0);
  });

  it("T10: end-to-end -do: persist-restore via activateDiscussMode then session_start", async () => {
    // Phase 1: session starts with --dm-read, then user switches off in-session
    pi._setFlag("dm-read", true);
    await sessionStart(createCtx({
      sessionManager: {
        getEntries: vi.fn().mockReturnValue([]),
      },
    }));
    await invoke(pi, "focus-discuss-off", "", createCtx());

    // Capture what was persisted
    const persisted = pi._entries.filter(
      (e: any) => e.type === "discuss-mode",
    );
    expect(persisted.length).toBeGreaterThanOrEqual(1);
    expect(persisted.at(-1).data).toEqual({ mode: "off", explicit: true });

    // Phase 2: simulate resume - clear the flag so restore from entries takes effect
    pi._setFlag("dm-read", false);
    const ctx2 = await sessionStart(createCtx({
      sessionManager: {
        getEntries: vi.fn().mockReturnValue(persisted),
      },
    }));

    // Restored mode should be off (last entry wins)
    expect(ctx2.ui.setStatus).toHaveBeenCalledWith("a1_discuss", "✅");
    const toolCall = pi._callbacks.tool_call[0];
    const result = await toolCall(
      { toolName: "write", input: { path: "/project/file.txt", content: "data" } },
      ctx2,
    );
    expect(result).toBeUndefined();
  });

  it("starts write guard off with --write-guard-off even when a persisted allowlist exists", async () => {
    await invoke(pi, "focus-discuss-off", "", createCtx({ hasUI: false }));
    pi._setFlag("write-guard-off", true);
    await sessionStart(createCtx({
      sessionManager: {
        getEntries: vi.fn().mockReturnValue([
          { type: "custom", customType: "write-guard", data: { mode: "allow", dirs: ["docs"] } },
        ]),
      },
    }));
    const result = await pi._callbacks.tool_call[0](
      { toolName: "write", input: { path: "/outside/file.txt", content: "data" } },
      createCtx(),
    );

    expect(result).toBeUndefined();
  });

  it("starts commit guard on with --commit-guard", async () => {
    await invoke(pi, "focus-discuss-off", "", createCtx({ hasUI: false }));
    pi._setFlag("commit-guard", true);
    await sessionStart();
    const result = await pi._callbacks.tool_call[0](
      { toolName: "bash", input: { command: "git commit -m test" } },
      createCtx(),
    );

    expect(result).toEqual({ block: true, reason: formatCommitGuardBlockedReason() });
  });

  it("starts commit guard off with --commit-guard-off even when persisted enabled", async () => {
    pi._setFlag("commit-guard-off", true);
    await sessionStart(createCtx({
      sessionManager: {
        getEntries: vi.fn().mockReturnValue([
          { type: "custom", customType: "focus-commit-guard", data: { enabled: true } },
        ]),
      },
    }));
    const result = await pi._callbacks.tool_call[0](
      { toolName: "bash", input: { command: "git commit -m test" } },
      createCtx(),
    );

    expect(result).toBeUndefined();
  });
});

describe("write guard parity", () => {
  let pi: any;

  beforeEach(async () => {
    pi = createPiMock();
    focusGuard(pi);
    await invoke(pi, "focus-discuss-off", "", createCtx({ hasUI: false }));
    await invoke(pi, "focus-commit-guard-off", "", createCtx({ hasUI: false }));
    await invoke(pi, "focus-write-guard", "docs", createCtx({ cwd: "/project" }));
  });

  it("blocks write tool targets outside the allowlist", async () => {
    const toolCall = pi._callbacks.tool_call[0];

    const result = await toolCall(
      { toolName: "write", input: { path: "/outside/file.txt", content: "data" } },
      createCtx({ cwd: "/project" }),
    );

    expect(result).toEqual(expect.objectContaining({ block: true }));
    expect(result.reason).toContain("[WRITE DENIED — OUTSIDE APPROVED SCOPE]");
    expect(result.reason).toContain("Blocked action");
    expect(result.reason).toContain("Why guarded");
    expect(result.reason).toContain("Next step");
    expect(result.reason).toContain("outside the allowed directories");
  });

  it("allows write tool targets inside the allowlist", async () => {
    const toolCall = pi._callbacks.tool_call[0];

    const result = await toolCall(
      { toolName: "write", input: { path: "./docs/file.txt", content: "data" } },
      createCtx({ cwd: "/project" }),
    );

    expect(result).toBeUndefined();
  });

  it("blocks edit tool targets outside the allowlist", async () => {
    const toolCall = pi._callbacks.tool_call[0];

    const result = await toolCall(
      { toolName: "edit", input: { path: "/outside/file.txt", edits: [] } },
      createCtx({ cwd: "/project" }),
    );

    expect(result).toEqual(expect.objectContaining({ block: true }));
    expect(result.reason).toContain("outside the allowed directories");
  });

  it("blocks bash write targets outside the allowlist", async () => {
    const toolCall = pi._callbacks.tool_call[0];

    const result = await toolCall(
      { toolName: "bash", input: { command: "echo hello > /outside/out.txt" } },
      createCtx({ cwd: "/project" }),
    );

    expect(result).toEqual(expect.objectContaining({ block: true }));
    expect(result.reason).toContain("[WRITE DENIED — OUTSIDE APPROVED SCOPE]");
    expect(result.reason).toContain("The bash command writes to");
  });

  it("persists write guard allowlist and updates status", async () => {
    expect(pi.appendEntry).toHaveBeenCalledWith("write-guard", { mode: "allow", dirs: ["docs"] });
    const ctx = await invoke(pi, "focus-write-guard", "docs", createCtx({ cwd: "/project" }));
    expect(ctx.ui.setStatus).toHaveBeenCalledWith("a2_write_guard", expect.any(String));
  });

  it("rejects an empty command allowlist without changing the existing policy", async () => {
    const ctx = await invoke(pi, "focus-write-guard", ",", createCtx({ cwd: "/project" }));

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "Write guard configuration is invalid: /focus-write-guard must name at least one directory. Give at least one directory, or use read-only discuss mode if you intend to forbid all writes.",
      "error",
    );
    const result = await pi._callbacks.tool_call[0](
      { toolName: "write", input: { path: "./docs/file.txt", content: "data" } },
      createCtx({ cwd: "/project" }),
    );
    expect(result).toBeUndefined();
  });

  it("treats 'all' as a literal directory token, not a disable shortcut", async () => {
    const ctx = await invoke(pi, "focus-write-guard", "all", createCtx({ cwd: "/project" }));

    // 'all' must now be persisted as a real directory, not as a session(off) override.
    expect(pi.appendEntry).toHaveBeenCalledWith("write-guard", { mode: "allow", dirs: ["all"] });
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("- /project/all"),
      "info",
    );

    // A write under <cwd>/all is allowed; a write outside is still blocked.
    const toolCall = pi._callbacks.tool_call[0];
    await expect(toolCall(
      { toolName: "write", input: { path: "/project/all/file.txt", content: "data" } },
      createCtx({ cwd: "/project" }),
    )).resolves.toBeUndefined();
    const denied = await toolCall(
      { toolName: "write", input: { path: "/outside/file.txt", content: "data" } },
      createCtx({ cwd: "/project" }),
    );
    expect(denied).toEqual(expect.objectContaining({ block: true }));
  });

  it("/focus-write-guard-all still disables the guard", async () => {
    await invoke(pi, "focus-write-guard-all", "", createCtx({ cwd: "/project" }));

    expect(pi.appendEntry).toHaveBeenCalledWith("write-guard", { mode: "off" });
    // With the guard off, a write outside any allowlist is no longer blocked.
    const result = await pi._callbacks.tool_call[0](
      { toolName: "write", input: { path: "/outside/file.txt", content: "data" } },
      createCtx({ cwd: "/project" }),
    );
    expect(result).toBeUndefined();
  });
});

describe("discuss mode parity", () => {
  let pi: any;

  beforeEach(async () => {
    pi = createPiMock();
    focusGuard(pi);
    await invoke(pi, "focus-write-guard-all", "", createCtx({ hasUI: false }));
    await invoke(pi, "focus-commit-guard-off", "", createCtx({ hasUI: false }));
    await invoke(pi, "focus-discuss-off", "", createCtx({ hasUI: false }));
  });

  it("blocks all tool calls in block mode", async () => {
    await invoke(pi, "focus-discuss-block", "", createCtx());
    const toolCall = pi._callbacks.tool_call[0];

    const result = await toolCall(
      { toolName: "read", input: { path: "README.md" } },
      createCtx(),
    );

    expect(result).toEqual(expect.objectContaining({ block: true }));
    expect(result.reason).toContain("[TOOL CALL DENIED — DISCUSS BLOCK MODE]");
    expect(result.reason).toContain("No tool calls may run.");
  });

  it("allows read, session-local, and extension tool calls in read mode", async () => {
    await invoke(pi, "focus-discuss-read", "", createCtx());
    const toolCall = pi._callbacks.tool_call[0];

    for (const toolName of ["read", "workpad", "arbitrary-extension-tool"]) {
      const result = await toolCall(
        { toolName, input: { path: "README.md" } },
        createCtx(),
      );

      expect(result).toBeUndefined();
    }
  });

  it("allows read-only bash in read mode", async () => {
    await invoke(pi, "focus-discuss-read", "", createCtx());
    const toolCall = pi._callbacks.tool_call[0];

    const result = await toolCall(
      { toolName: "bash", input: { command: "ls -la" } },
      createCtx(),
    );

    expect(result).toBeUndefined();
  });

  it("blocks write and edit tool calls in read mode", async () => {
    await invoke(pi, "focus-discuss-read", "", createCtx());
    const toolCall = pi._callbacks.tool_call[0];

    for (const toolName of ["write", "edit"]) {
      const result = await toolCall(
        { toolName, input: { path: "README.md" } },
        createCtx(),
      );

      expect(result).toEqual(expect.objectContaining({ block: true }));
      expect(result.reason).toContain("[TOOL CALL DENIED — DISCUSS READ-ONLY MODE]");
    }
  });

  it("blocks write-like bash in read mode", async () => {
    await invoke(pi, "focus-discuss-read", "", createCtx());
    const toolCall = pi._callbacks.tool_call[0];

    const result = await toolCall(
      { toolName: "bash", input: { command: "touch file.txt" } },
      createCtx(),
    );

    expect(result).toEqual(expect.objectContaining({ block: true }));
    expect(result.reason).toContain("[TOOL CALL DENIED — DISCUSS READ-ONLY MODE]");
    expect(result.reason).toContain("Write and edit calls are blocked.");
    expect(result.reason).toContain("Bash commands must be classified as read-only.");
    expect(result.reason).toContain("All other tool calls may run.");
  });

  it("persists discuss mode, updates status, and states the strict read contract", async () => {
    const ctx = await invoke(pi, "focus-discuss-read", "", createCtx());
    expect(pi.appendEntry).toHaveBeenCalledWith("discuss-mode", { mode: "read", explicit: true });
    expect(ctx.ui.setStatus).toHaveBeenCalledWith("a1_discuss", "📖");
    expect(pi._messages.at(-1).msg.content).toContain("Write and edit calls are blocked.");
    expect(pi._messages.at(-1).msg.content).toContain("Bash is permitted only when the guard classifies it as read-only.");
    expect(pi._messages.at(-1).msg.content).not.toContain("scratch");
  });

  it("changes mode before processing a transformed inline request", async () => {
    const ctx = createCtx();
    const result = await pi._callbacks.input[0]({
      type: "input",
      text: "-dr: inspect the repository",
      source: "interactive",
    }, ctx);

    expect(result).toEqual({ action: "transform", text: "inspect the repository", images: undefined });
    expect(ctx.ui.setStatus).toHaveBeenCalledWith("a1_discuss", "📖");
    expect(pi.appendEntry).toHaveBeenCalledWith("discuss-mode", { mode: "read", explicit: true });
    expect(pi._messages.at(-1)).toEqual(expect.objectContaining({
      msg: expect.objectContaining({
        customType: "discuss-mode",
        content: expect.stringContaining("Strict-Discuss mode started by user in READ-ONLY-mode."),
        display: true,
      }),
      opts: { triggerTurn: false },
    }));

    const toolResult = await pi._callbacks.tool_call[0](
      { toolName: "write", input: { path: "/project/file.txt", content: "data" } },
      ctx,
    );
    expect(toolResult).toEqual(expect.objectContaining({ block: true }));
  });

  it("defers a queued inline transition until its user message starts", async () => {
    const ctx = createCtx();
    const result = await pi._callbacks.input[0]({
      type: "input",
      text: "-dr: hello",
      source: "interactive",
      streamingBehavior: "followUp",
    }, ctx);

    expect(result).toEqual({ action: "transform", text: "hello", images: undefined });
    expect(ctx.ui.setStatus).not.toHaveBeenCalledWith("a1_discuss", "📖");
    expect(await pi._callbacks.tool_call[0]({ toolName: "write", input: { path: "/project/file.txt", content: "data" } }, ctx)).toBeUndefined();

    await pi._callbacks.message_start[0]({ type: "message_start", message: { role: "user", content: "hello" } }, ctx);

    expect(ctx.ui.setStatus).toHaveBeenCalledWith("a1_discuss", "📖");
    expect(await pi._callbacks.tool_call[0]({ toolName: "write", input: { path: "/project/file.txt", content: "data" } }, ctx)).toEqual(expect.objectContaining({ block: true }));
    expect(pi._messages.at(-1)).toEqual(expect.objectContaining({
      msg: expect.objectContaining({ customType: "discuss-mode", content: expect.stringContaining("Strict-Discuss mode started by user in READ-ONLY-mode.") }),
      opts: expect.objectContaining({ deliverAs: "steer" }),
    }));
  });

  it("activates a steer directive immediately", async () => {
    const ctx = createCtx();
    await pi._callbacks.input[0]({
      type: "input",
      text: "-dr: steer now",
      source: "interactive",
      streamingBehavior: "steer",
    }, ctx);

    expect(ctx.ui.setStatus).toHaveBeenCalledWith("a1_discuss", "📖");
    expect(pi._messages.at(-1)).toEqual(expect.objectContaining({
      msg: expect.objectContaining({ customType: "discuss-mode" }),
      opts: { triggerTurn: false },
    }));
  });

  it("keeps deferred transitions aligned with every queued follow-up", async () => {
    const ctx = createCtx();
    await pi._callbacks.input[0]({ type: "input", text: "plain follow-up", source: "interactive", streamingBehavior: "followUp" }, ctx);
    await pi._callbacks.input[0]({ type: "input", text: "-dr: read follow-up", source: "interactive", streamingBehavior: "followUp" }, ctx);

    await pi._callbacks.message_start[0]({ type: "message_start", message: { role: "user", content: "plain follow-up" } }, ctx);
    expect(ctx.ui.setStatus).not.toHaveBeenCalledWith("a1_discuss", "📖");
    await pi._callbacks.message_start[0]({ type: "message_start", message: { role: "user", content: "read follow-up" } }, ctx);
    expect(ctx.ui.setStatus).toHaveBeenCalledWith("a1_discuss", "📖");
  });

  it("clears deferred transitions when the agent settles", async () => {
    const ctx = createCtx();
    await pi._callbacks.input[0]({ type: "input", text: "-dr: discarded", source: "interactive", streamingBehavior: "followUp" }, ctx);
    await pi._callbacks.agent_settled[0]({}, ctx);

    await pi._callbacks.message_start[0]({ type: "message_start", message: { role: "user", content: "later prompt" } }, ctx);
    expect(ctx.ui.setStatus).not.toHaveBeenCalledWith("a1_discuss", "📖");
  });

  it("handles a directive-only request without starting an agent turn", async () => {
    const result = await pi._callbacks.input[0]({
      type: "input",
      text: "-db:",
      source: "rpc",
    }, createCtx());

    expect(result).toEqual({ action: "handled" });
    await expect(pi._callbacks.tool_call[0]({ toolName: "read", input: { path: "README.md" } }, createCtx())).resolves.toEqual(
      expect.objectContaining({ block: true }),
    );
  });

  it("persists off-tombstone for inline -do: directive", async () => {
    const result = await pi._callbacks.input[0]({
      type: "input",
      text: "-do: implement the change",
      source: "interactive",
    }, createCtx());

    expect(result).toEqual({ action: "transform", text: "implement the change", images: undefined });
    expect(pi.appendEntry).toHaveBeenCalledWith("discuss-mode", { mode: "off", explicit: true });
  });

  it("persists off-tombstone for /focus-discuss-off", async () => {
    await invoke(pi, "focus-discuss-off", "", createCtx());
    expect(pi.appendEntry).toHaveBeenCalledWith("discuss-mode", { mode: "off", explicit: true });
  });

  it("does not parse extension-generated messages", async () => {
    const result = await pi._callbacks.input[0]({
      type: "input",
      text: "-dr: injected status",
      source: "extension",
    }, createCtx());

    expect(result).toEqual({ action: "continue" });
    const toolResult = await pi._callbacks.tool_call[0](
      { toolName: "write", input: { path: "/project/file.txt", content: "data" } },
      createCtx(),
    );
    expect(toolResult).toBeUndefined();
  });
});

describe("commit guard", () => {
  let pi: any;

  beforeEach(async () => {
    pi = createPiMock();
    focusGuard(pi);
    await invoke(pi, "focus-discuss-off", "", createCtx({ hasUI: false }));
    await invoke(pi, "focus-write-guard-all", "", createCtx({ hasUI: false }));
    await invoke(pi, "focus-commit-guard-off", "", createCtx({ hasUI: false }));
  });

  it("reports status through /focus-commit-guard", async () => {
    const ctx = await invoke(pi, "focus-commit-guard");
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Commit guard is OFF"), "info");
  });

  it("enables via /focus-commit-guard-on and updates footer status", async () => {
    const ctx = await invoke(pi, "focus-commit-guard-on");
    expect(pi.appendEntry).toHaveBeenCalledWith("focus-commit-guard", { enabled: true });
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(COMMIT_GUARD_STATUS_KEY, expect.any(String));
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Commit guard enabled"), "info");
  });

  it("blocks bash commands containing git commit when enabled", async () => {
    await invoke(pi, "focus-commit-guard-on");
    const toolCall = pi._callbacks.tool_call[0];

    const result = await toolCall(
      { toolName: "bash", input: { command: "git commit -m test" } },
      createCtx(),
    );

    expect(result).toEqual({ block: true, reason: formatCommitGuardBlockedReason() });
    expect(result.reason).toContain("Blocked action");
    expect(result.reason).toContain("Why guarded");
    expect(result.reason).toContain("Next step");
    expect(result.reason).toContain("review `git diff` together");
  });

  it("allows bash commands containing git commit when disabled", async () => {
    const toolCall = pi._callbacks.tool_call[0];

    const result = await toolCall(
      { toolName: "bash", input: { command: "git commit -m test" } },
      createCtx(),
    );

    expect(result).toBeUndefined();
  });

  it("allows non-commit bash commands when enabled", async () => {
    await invoke(pi, "focus-commit-guard-on");
    const toolCall = pi._callbacks.tool_call[0];

    const result = await toolCall(
      { toolName: "bash", input: { command: "git status --short" } },
      createCtx(),
    );

    expect(result).toBeUndefined();
  });
});

describe("crazy-find guard", () => {
  let pi: any;

  beforeEach(async () => {
    pi = createPiMock();
    focusGuard(pi);
    await invoke(pi, "focus-discuss-off", "", createCtx({ hasUI: false }));
    await invoke(pi, "focus-write-guard-all", "", createCtx({ hasUI: false }));
    await invoke(pi, "focus-commit-guard-off", "", createCtx({ hasUI: false }));
  });

  it("is ON by default on a fresh start and blocks find / but allows find ./src", async () => {
    await pi._callbacks.session_start[0]({}, createCtx());
    const toolCall = pi._callbacks.tool_call[0];

    const blocked = await toolCall(
      { toolName: "bash", input: { command: "find / -name x" } },
      createCtx(),
    );
    expect(blocked).toEqual(expect.objectContaining({ block: true }));
    expect(blocked.reason).toContain("[BASH DENIED — CRAZY FIND GUARD]");

    const allowed = await toolCall(
      { toolName: "bash", input: { command: "find ./src -name x" } },
      createCtx(),
    );
    expect(allowed).toBeUndefined();
  });

  it("/focus-crazy-find-guard-off disables the guard and allows find /", async () => {
    await invoke(pi, "focus-crazy-find-guard-off");
    expect(pi.appendEntry).toHaveBeenCalledWith("focus-crazy-find-guard", { enabled: false });

    const result = await pi._callbacks.tool_call[0](
      { toolName: "bash", input: { command: "find / -name x" } },
      createCtx(),
    );
    expect(result).toBeUndefined();
  });

  it("/focus-crazy-find-guard-on re-enables the guard and blocks find /", async () => {
    await invoke(pi, "focus-crazy-find-guard-off", "", createCtx({ hasUI: false }));
    await invoke(pi, "focus-crazy-find-guard-on");
    expect(pi.appendEntry).toHaveBeenCalledWith("focus-crazy-find-guard", { enabled: true });

    const result = await pi._callbacks.tool_call[0](
      { toolName: "bash", input: { command: "find / -name x" } },
      createCtx(),
    );
    expect(result).toEqual(expect.objectContaining({ block: true }));
    expect(result.reason).toContain("[BASH DENIED — CRAZY FIND GUARD]");
  });

  it("/focus-crazy-find-guard reports status via notify", async () => {
    await invoke(pi, "focus-crazy-find-guard-on");
    const ctx = await invoke(pi, "focus-crazy-find-guard");
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("ON"), "info");

    await invoke(pi, "focus-crazy-find-guard-off");
    const ctx2 = await invoke(pi, "focus-crazy-find-guard");
    expect(ctx2.ui.notify).toHaveBeenCalledWith(expect.stringContaining("OFF"), "info");
  });

  it("starts disabled with --crazy-find-guard-off even when persisted enabled", async () => {
    pi._setFlag("crazy-find-guard-off", true);
    await pi._callbacks.session_start[0](
      {},
      createCtx({
        sessionManager: {
          getEntries: vi.fn().mockReturnValue([
            { type: "custom", customType: "focus-crazy-find-guard", data: { enabled: true } },
          ]),
        },
      }),
    );
    expect(pi.appendEntry).toHaveBeenCalledWith("focus-crazy-find-guard", { enabled: false });

    const result = await pi._callbacks.tool_call[0](
      { toolName: "bash", input: { command: "find / -name x" } },
      createCtx(),
    );
    expect(result).toBeUndefined();
  });

  it("starts enabled with --crazy-find-guard", async () => {
    pi._setFlag("crazy-find-guard", true);
    await pi._callbacks.session_start[0](
      {},
      createCtx({
        sessionManager: {
          getEntries: vi.fn().mockReturnValue([
            { type: "custom", customType: "focus-crazy-find-guard", data: { enabled: false } },
          ]),
        },
      }),
    );
    expect(pi.appendEntry).toHaveBeenCalledWith("focus-crazy-find-guard", { enabled: true });

    const result = await pi._callbacks.tool_call[0](
      { toolName: "bash", input: { command: "find / -name x" } },
      createCtx(),
    );
    expect(result).toEqual(expect.objectContaining({ block: true }));
  });

  it("starts enabled with --crazy-find-guard-on", async () => {
    pi._setFlag("crazy-find-guard-on", true);
    await pi._callbacks.session_start[0]({}, createCtx());
    expect(pi.appendEntry).toHaveBeenCalledWith("focus-crazy-find-guard", { enabled: true });
  });

  it("restores persisted disabled state on session_start with no flags", async () => {
    await pi._callbacks.session_start[0](
      {},
      createCtx({
        sessionManager: {
          getEntries: vi.fn().mockReturnValue([
            { type: "custom", customType: "focus-crazy-find-guard", data: { enabled: false } },
          ]),
        },
      }),
    );

    const result = await pi._callbacks.tool_call[0](
      { toolName: "bash", input: { command: "find / -name x" } },
      createCtx(),
    );
    expect(result).toBeUndefined();
  });

  it("restores persisted enabled state on session_start with no flags", async () => {
    await pi._callbacks.session_start[0](
      {},
      createCtx({
        sessionManager: {
          getEntries: vi.fn().mockReturnValue([
            { type: "custom", customType: "focus-crazy-find-guard", data: { enabled: true } },
          ]),
        },
      }),
    );

    const result = await pi._callbacks.tool_call[0](
      { toolName: "bash", input: { command: "find ~ -name x" } },
      createCtx(),
    );
    expect(result).toEqual(expect.objectContaining({ block: true }));
  });

  it("does not persist on a fresh default-ON start", async () => {
    await pi._callbacks.session_start[0](
      {},
      createCtx({ sessionManager: { getEntries: vi.fn().mockReturnValue([]) } }),
    );
    const cfEntries = pi._entries.filter(
      (e: any) => e.type === "focus-crazy-find-guard",
    );
    expect(cfEntries).toHaveLength(0);
  });

  it("denial names the offending path and mentions the off command", async () => {
    await invoke(pi, "focus-crazy-find-guard-on");
    const result = await pi._callbacks.tool_call[0](
      { toolName: "bash", input: { command: "find / -name x" } },
      createCtx(),
    );
    expect(result).toEqual(expect.objectContaining({ block: true }));
    expect(result.reason).toContain("[BASH DENIED — CRAZY FIND GUARD]");
    expect(result.reason).toContain("/");
    expect(result.reason).toContain("/focus-crazy-find-guard-off");
  });

  it("blocks a chained command containing a crazy find", async () => {
    await invoke(pi, "focus-crazy-find-guard-on");
    const result = await pi._callbacks.tool_call[0](
      { toolName: "bash", input: { command: 'find ~/dev/concept -name "x.md"; find / -name "x.md"' } },
      createCtx(),
    );
    expect(result).toEqual(expect.objectContaining({ block: true }));
    expect(result.reason).toContain("[BASH DENIED — CRAZY FIND GUARD]");
  });

  it("does not block non-find bash commands when enabled", async () => {
    await invoke(pi, "focus-crazy-find-guard-on");
    const result = await pi._callbacks.tool_call[0](
      { toolName: "bash", input: { command: "ls -la" } },
      createCtx(),
    );
    expect(result).toBeUndefined();
  });
});

describe("write guard incremental edit (+/-)", () => {
  let pi: any;
  let tmpDir: string;

  beforeEach(async () => {
    pi = createPiMock();
    focusGuard(pi);
    tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "pi-focus-incremental-cmd-"));
    await fsPromises.mkdir(path.join(tmpDir, "src"), { recursive: true });
    await fsPromises.mkdir(path.join(tmpDir, "test"), { recursive: true });
  });

  afterEach(async () => {
    try {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
    catch {
      // ignore
    }
  });

  it("+dir appends to the active allowlist", async () => {
    await invoke(pi, "focus-write-guard", "src", createCtx({ cwd: tmpDir }));
    const ctx = await invoke(pi, "focus-write-guard", "+test", createCtx({ cwd: tmpDir }));

    expect(pi.appendEntry).toHaveBeenCalledWith("write-guard", { mode: "allow", dirs: ["src", "test"] });
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Write guard updated"), "info");
  });

  it("+dir that already resolves to the same path is a no-op (dedup)", async () => {
    await invoke(pi, "focus-write-guard", "src", createCtx({ cwd: tmpDir }));
    await invoke(pi, "focus-write-guard", "+./src", createCtx({ cwd: tmpDir }));

    expect(pi.appendEntry).toHaveBeenLastCalledWith("write-guard", { mode: "allow", dirs: ["src"] });
  });

  it("-dir removes from the active allowlist", async () => {
    await invoke(pi, "focus-write-guard", "src test", createCtx({ cwd: tmpDir }));
    const ctx = await invoke(pi, "focus-write-guard", "-src", createCtx({ cwd: tmpDir }));

    expect(pi.appendEntry).toHaveBeenCalledWith("write-guard", { mode: "allow", dirs: ["test"] });
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Write guard updated"), "info");
  });

  it("removing the last entry is disallowed and leaves the list unchanged", async () => {
    await invoke(pi, "focus-write-guard", "src", createCtx({ cwd: tmpDir }));
    const ctx = await invoke(pi, "focus-write-guard", "-src", createCtx({ cwd: tmpDir }));

    // List must remain [src]: a write outside [src] is still blocked.
    const toolCall = pi._callbacks.tool_call[0];
    const denied = await toolCall(
      { toolName: "write", input: { path: path.join(tmpDir, "test/file.txt"), content: "data" } },
      createCtx({ cwd: tmpDir }),
    );
    expect(denied).toEqual(expect.objectContaining({ block: true }));

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "That would empty the allowlist. The list is unchanged.\n"
        + "• disable the guard entirely  →  /focus-write-guard-all\n"
        + "• set a new list              →  /focus-write-guard <dirs>",
      "warning",
    );
  });

  it("+dir turns the guard ON when it is currently off", async () => {
    await invoke(pi, "focus-write-guard-all", "", createCtx({ hasUI: false, cwd: tmpDir }));
    await invoke(pi, "focus-write-guard", "+src", createCtx({ cwd: tmpDir }));

    expect(pi.appendEntry).toHaveBeenCalledWith("write-guard", { mode: "allow", dirs: ["src"] });
    const toolCall = pi._callbacks.tool_call[0];
    const denied = await toolCall(
      { toolName: "write", input: { path: "/outside/file.txt", content: "data" } },
      createCtx({ cwd: tmpDir }),
    );
    expect(denied).toEqual(expect.objectContaining({ block: true }));
  });

  it("unprefixed tokens still use SET mode (replace the whole list)", async () => {
    await invoke(pi, "focus-write-guard", "src", createCtx({ cwd: tmpDir }));
    const ctx = await invoke(pi, "focus-write-guard", "test", createCtx({ cwd: tmpDir }));

    expect(pi.appendEntry).toHaveBeenCalledWith("write-guard", { mode: "allow", dirs: ["test"] });
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Write guard set for this session"), "info");
  });

  it("mixed prefixed/unprefixed tokens are rejected via the config-error path", async () => {
    await invoke(pi, "focus-write-guard", "src", createCtx({ cwd: tmpDir }));
    const ctx = await invoke(pi, "focus-write-guard", "+src docs", createCtx({ cwd: tmpDir }));

    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Write guard configuration is invalid"), "error");
  });

  it("-dir that matches nothing is a no-op info notice naming the missing dir", async () => {
    await invoke(pi, "focus-write-guard", "src", createCtx({ cwd: tmpDir }));
    const ctx = await invoke(pi, "focus-write-guard", "-nosuch", createCtx({ cwd: tmpDir }));

    // No new persist; the policy is still exactly [src].
    const toolCall = pi._callbacks.tool_call[0];
    const denied = await toolCall(
      { toolName: "write", input: { path: path.join(tmpDir, "test/file.txt"), content: "data" } },
      createCtx({ cwd: tmpDir }),
    );
    expect(denied).toEqual(expect.objectContaining({ block: true }));
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "Not in the allowlist / nothing to remove: nosuch",
      "info",
    );
  });

  it("-dir while the guard is off yields the nothing-to-remove notice and does not set a session override", async () => {
    await invoke(pi, "focus-write-guard-all", "", createCtx({ hasUI: false, cwd: tmpDir }));
    const ctx = await invoke(pi, "focus-write-guard", "-src", createCtx({ cwd: tmpDir }));

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "Not in the allowlist / nothing to remove: src",
      "info",
    );
    // No write-guard entry persisted by the removal itself (only the off entry from /focus-write-guard-all).
    expect(pi.appendEntry).toHaveBeenCalledWith("write-guard", { mode: "off" });
    expect(pi.appendEntry).not.toHaveBeenCalledWith("write-guard", { mode: "allow", dirs: ["src"] });
    // Guard is still off: a write outside any allowlist is not blocked.
    const result = await pi._callbacks.tool_call[0](
      { toolName: "write", input: { path: "/outside/file.txt", content: "data" } },
      createCtx({ cwd: tmpDir }),
    );
    expect(result).toBeUndefined();
  });

  it("multi-token +a -b applies the add and the remove together", async () => {
    await invoke(pi, "focus-write-guard", "src test", createCtx({ cwd: tmpDir }));
    const ctx = await invoke(pi, "focus-write-guard", "+docs -src", createCtx({ cwd: tmpDir }));

    // Resulting allowlist is [test, docs]: src removed, docs appended, order preserved.
    expect(pi.appendEntry).toHaveBeenLastCalledWith("write-guard", { mode: "allow", dirs: ["test", "docs"] });
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Write guard updated"), "info");

    // Behavior check: a write into test/ is allowed, into src/ is blocked.
    const toolCall = pi._callbacks.tool_call[0];
    await expect(toolCall(
      { toolName: "write", input: { path: path.join(tmpDir, "test/file.txt"), content: "data" } },
      createCtx({ cwd: tmpDir }),
    )).resolves.toBeUndefined();
    const denied = await toolCall(
      { toolName: "write", input: { path: path.join(tmpDir, "src/file.txt"), content: "data" } },
      createCtx({ cwd: tmpDir }),
    );
    expect(denied).toEqual(expect.objectContaining({ block: true }));
  });
});

describe("write guard symlink policy", () => {
  let pi: any;
  let root: string;
  let proj: string;
  let outside: string;
  let savedPolicyEnv: string | undefined;
  let savedDirsEnv: string | undefined;

  const SYMLINK_POLICY_ENV = "PI_WRITE_GUARD_SYMLINK_POLICY";
  const DIRS_ENV = "PI_WRITE_GUARD_DIRS";

  async function sessionStart(ctx = createCtx({ cwd: proj })) {
    await pi._callbacks.session_start[0]({}, ctx);
    return ctx;
  }

  async function activateResolveMode() {
    await invoke(pi, "focus-discuss-off", "", createCtx({ hasUI: false }));
    await invoke(pi, "focus-commit-guard-off", "", createCtx({ hasUI: false }));
    pi._setFlag("write-guard", "./docs");
    await sessionStart();
  }

  async function activateLexicalMode() {
    await invoke(pi, "focus-discuss-off", "", createCtx({ hasUI: false }));
    await invoke(pi, "focus-commit-guard-off", "", createCtx({ hasUI: false }));
    pi._setFlag("write-guard", "./docs");
    pi._setFlag("write-guard-lexical", true);
    await sessionStart();
  }

  beforeEach(async () => {
    pi = createPiMock();
    focusGuard(pi);
    savedPolicyEnv = process.env[SYMLINK_POLICY_ENV];
    savedDirsEnv = process.env[DIRS_ENV];
    delete process.env[SYMLINK_POLICY_ENV];
    delete process.env[DIRS_ENV];
    root = await fsPromises.mkdtemp(path.join(os.tmpdir(), "pi-focus-symlink-guard-test-"));
    proj = path.join(root, "proj");
    outside = path.join(root, "outside");
    await fsPromises.mkdir(path.join(proj, "docs"), { recursive: true });
    await fsPromises.mkdir(outside, { recursive: true });
  });

  afterEach(async () => {
    if (savedPolicyEnv === undefined) delete process.env[SYMLINK_POLICY_ENV];
    else process.env[SYMLINK_POLICY_ENV] = savedPolicyEnv;
    if (savedDirsEnv === undefined) delete process.env[DIRS_ENV];
    else process.env[DIRS_ENV] = savedDirsEnv;
    await fsPromises.rm(root, { recursive: true, force: true });
  });

  it("resolve mode (default): blocks a write through an in-tree symlink pointing outside, with the resolved path in the reason", async () => {
    await activateResolveMode();
    await fsPromises.symlink(outside, path.join(proj, "docs", "link"));
    const outsideReal = await fsPromises.realpath(outside);

    const result = await pi._callbacks.tool_call[0](
      { toolName: "write", input: { path: path.join(proj, "docs", "link", "f.txt"), content: "data" } },
      createCtx({ cwd: proj }),
    );

    expect(result).toEqual(expect.objectContaining({ block: true }));
    expect(result.reason).toContain("[WRITE DENIED — OUTSIDE APPROVED SCOPE]");
    expect(result.reason).toContain("outside the allowed directories");
    expect(result.reason).toContain(`It resolves via symlink to '${path.join(outsideReal, "f.txt")}'`);
  });

  it("resolve mode: blocks a write through a DANGLING in-tree symlink whose target lands outside (hole closed end-to-end)", async () => {
    await activateResolveMode();
    await fsPromises.symlink(path.join(outside, "nope"), path.join(proj, "docs", "dang"));
    // target <outside>/nope/f.txt does not exist on disk

    const result = await pi._callbacks.tool_call[0](
      { toolName: "write", input: { path: path.join(proj, "docs", "dang", "f.txt"), content: "data" } },
      createCtx({ cwd: proj }),
    );

    expect(result).toEqual(expect.objectContaining({ block: true }));
    expect(result.reason).toContain("outside the allowed directories");
    expect(result.reason).toContain(`It resolves via symlink to '${path.join(await fsPromises.realpath(outside), "nope", "f.txt")}'`);
  });

  it("resolve mode: allows a plain write inside the allowlist without symlinks (regression)", async () => {
    await activateResolveMode();

    const result = await pi._callbacks.tool_call[0](
      { toolName: "write", input: { path: path.join(proj, "docs", "f.txt"), content: "data" } },
      createCtx({ cwd: proj }),
    );

    expect(result).toBeUndefined();
  });

  it("lexical mode (flag): allows a write through an in-tree symlink pointing outside the tree", async () => {
    await activateLexicalMode();
    await fsPromises.symlink(outside, path.join(proj, "docs", "link"));

    const result = await pi._callbacks.tool_call[0](
      { toolName: "write", input: { path: path.join(proj, "docs", "link", "f.txt"), content: "data" } },
      createCtx({ cwd: proj }),
    );

    expect(result).toBeUndefined();
  });

  it("lexical mode: still blocks a write to a lexically-outside path", async () => {
    await activateLexicalMode();

    const result = await pi._callbacks.tool_call[0](
      { toolName: "write", input: { path: "/elsewhere/f.txt", content: "data" } },
      createCtx({ cwd: proj }),
    );

    expect(result).toEqual(expect.objectContaining({ block: true }));
    expect(result.reason).toContain("outside the allowed directories");
  });

  it("lexical mode: deny reason for a plain outside write does not mention symlink resolution", async () => {
    await activateLexicalMode();

    const result = await pi._callbacks.tool_call[0](
      { toolName: "write", input: { path: "/elsewhere/f.txt", content: "data" } },
      createCtx({ cwd: proj }),
    );

    expect(result).toEqual(expect.objectContaining({ block: true }));
    expect(result.reason).not.toContain("resolves via symlink");
  });

  it("bash parity, resolve mode: redirect through an in-tree symlink pointing outside is blocked with the resolution sub-line", async () => {
    await activateResolveMode();
    await fsPromises.symlink(outside, path.join(proj, "docs", "linkdir"));
    const outsideReal = await fsPromises.realpath(outside);

    const result = await pi._callbacks.tool_call[0](
      { toolName: "bash", input: { command: `echo hi > ${path.join(proj, "docs", "linkdir", "f.txt")}` } },
      createCtx({ cwd: proj }),
    );

    expect(result).toEqual(expect.objectContaining({ block: true }));
    expect(result.reason).toContain("[WRITE DENIED — OUTSIDE APPROVED SCOPE]");
    expect(result.reason).toContain(`→ resolves via symlink to '${path.join(outsideReal, "f.txt")}'`);
  });

  it("bash parity, lexical mode: same redirect through the symlink is allowed", async () => {
    await activateLexicalMode();
    await fsPromises.symlink(outside, path.join(proj, "docs", "linkdir"));

    const result = await pi._callbacks.tool_call[0](
      { toolName: "bash", input: { command: `echo hi > ${path.join(proj, "docs", "linkdir", "f.txt")}` } },
      createCtx({ cwd: proj }),
    );

    expect(result).toBeUndefined();
  });

  it("resolve mode: a symlink loop (a -> b -> a) inside the tree fails safe to a denial, not an unhandled throw", async () => {
    await activateResolveMode();
    const la = path.join(proj, "docs", "la");
    const lb = path.join(proj, "docs", "lb");
    await fsPromises.symlink("lb", la);
    await fsPromises.symlink("la", lb);

    const result = await pi._callbacks.tool_call[0](
      { toolName: "write", input: { path: path.join(la, "f.txt"), content: "data" } },
      createCtx({ cwd: proj }),
    );

    expect(result).toEqual(expect.objectContaining({ block: true }));
    expect(result.reason).toContain("symlink chain could not be resolved");
  });

  it("env activation: PI_WRITE_GUARD_SYMLINK_POLICY=lexical + session_start yields lexical behavior", async () => {
    process.env[SYMLINK_POLICY_ENV] = "lexical";
    await invoke(pi, "focus-discuss-off", "", createCtx({ hasUI: false }));
    await invoke(pi, "focus-commit-guard-off", "", createCtx({ hasUI: false }));
    pi._setFlag("write-guard", "./docs");
    await sessionStart();
    await fsPromises.symlink(outside, path.join(proj, "docs", "link"));

    const result = await pi._callbacks.tool_call[0](
      { toolName: "write", input: { path: path.join(proj, "docs", "link", "f.txt"), content: "data" } },
      createCtx({ cwd: proj }),
    );

    expect(result).toBeUndefined();
  });
});
