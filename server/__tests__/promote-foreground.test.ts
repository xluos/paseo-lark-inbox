import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  larkInboxSettings,
  pruneStaleBoundAgentsFromChatWorkspaces,
  stripStaleBoundAgent,
  type LarkInboxSettings,
} from "../../shared/contracts";
import { ChatAgentRouter } from "../chat-agents";
import { resolvePaths } from "../paths";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface CreatedAgentCall {
  cwd?: string;
  title?: string;
  background?: boolean;
  labels?: Record<string, string>;
  prompt?: string;
}

function makeFakePaseo(timelinesByAgent: Record<string, unknown[]>) {
  let seq = 0;
  const createdCalls: CreatedAgentCall[] = [];
  const archivedIds: string[] = [];

  const fakePaseo = {
    providers: {
      listModels: async () => ({ models: [{ id: "gpt-6.2-sol", isDefault: true }] }),
      listModes: async () => ({ modes: [{ id: "full-access", label: "Full Access" }] }),
    },
    agents: {
      create: async (opts: CreatedAgentCall) => {
        seq += 1;
        createdCalls.push(opts);
        return { id: `agent-${seq}` };
      },
      ref: (agentId: string) => ({
        send: async () => {},
        archive: async () => {
          archivedIds.push(agentId);
          return { archivedAt: new Date().toISOString() };
        },
        timeline: {
          refetch: async () => ({
            entries: timelinesByAgent[agentId] ?? [],
            hasOlder: false,
            startCursor: null,
          }),
        },
      }),
    },
  } as unknown as PluginHandlerContext["paseo"];

  return { fakePaseo, createdCalls, archivedIds };
}

function makeSettings(larkxHome: string, workDir: string): LarkInboxSettings {
  return larkInboxSettings.schema.parse({
    larkxHome,
    defaultProvider: "codex/gpt-6.2-sol",
    defaultWorkspaceCwd: workDir,
    sessionMode: "per_chat_background",
  });
}

describe("ChatAgentRouter.promoteChatToForeground", () => {
  it("creates an unbound foreground task by default without archiving or hijacking the background chat agent", async () => {
    const larkxHome = makeTempDir("lark-promote-home-");
    const workDir = makeTempDir("lark-promote-work-");
    const settings = makeSettings(larkxHome, workDir);
    const paths = resolvePaths(settings);

    const { fakePaseo, createdCalls, archivedIds } = makeFakePaseo({
      "agent-1": [
        {
          seq: 1,
          timestamp: "2026-12-09T06:00:00.000Z",
          item: { type: "user_message", text: "线上接口 500 报错，帮忙看下日志" },
        },
        {
          seq: 2,
          timestamp: "2026-12-09T06:01:00.000Z",
          item: { type: "assistant_message", text: "初步定位是上游超时导致的空指针" },
        },
      ],
    });

    const router = new ChatAgentRouter(paths.chatAgentsPath);
    router.attachPaseo(fakePaseo);

    // Seed an existing background session (agent-1)
    const initial = await router.sendToChat({
      chatId: "chat-oncall",
      chatName: "排查群",
      prompt: "线上接口 500 报错",
      settings,
      paths,
    });
    assert.equal(initial.ok, true);
    assert.equal(initial.agentId, "agent-1");
    assert.equal(createdCalls[0].background, true);

    // Promote to foreground WITHOUT binding the Feishu chat
    const promoted = await router.promoteChatToForeground({
      chatId: "chat-oncall",
      chatName: "排查群",
      sourceAgentId: "agent-1",
      title: "排查线上 500 报错",
      bindChat: false,
      settings,
      paths,
    });

    assert.equal(promoted.ok, true);
    assert.equal(promoted.agentId, "agent-2");
    assert.equal(promoted.title, "排查线上 500 报错");
    assert.equal(promoted.bound, false);
    assert.equal(promoted.archivedSource, false);
    assert.equal(archivedIds.length, 0);
    // Background session mapping stays untouched
    assert.equal(router.getAgentIdForChat("chat-oncall"), "agent-1");

    const fgCall = createdCalls[1];
    assert.equal(fgCall.background, false);
    assert.equal(fgCall.labels?.["lark-inbox/assistant"], undefined);
    assert.equal(fgCall.labels?.["lark-inbox/promoted-from-chat"], "chat-oncall");
    assert.match(fgCall.prompt ?? "", /未绑定原飞书会话/);
    assert.match(fgCall.prompt ?? "", /线上接口 500 报错，帮忙看下日志/);
    assert.match(fgCall.prompt ?? "", /初步定位是上游超时导致的空指针/);
  });

  it("creates a bound foreground assistant and archives the old background session when bindChat is true", async () => {
    const larkxHome = makeTempDir("lark-promote-bind-home-");
    const workDir = makeTempDir("lark-promote-bind-work-");
    const settings = makeSettings(larkxHome, workDir);
    const paths = resolvePaths(settings);

    const { fakePaseo, createdCalls, archivedIds } = makeFakePaseo({
      "agent-1": [
        {
          seq: 1,
          timestamp: "2026-12-09T06:00:00.000Z",
          item: { type: "user_message", text: "这个需求明天上线前需要联调" },
        },
      ],
    });

    const router = new ChatAgentRouter(paths.chatAgentsPath);
    router.attachPaseo(fakePaseo);

    await router.sendToChat({
      chatId: "chat-proj",
      chatName: "项目联调群",
      prompt: "这个需求明天上线前需要联调",
      settings,
      paths,
    });

    const promoted = await router.promoteChatToForeground({
      chatId: "chat-proj",
      chatName: "项目联调群",
      bindChat: true,
      settings,
      paths,
    });

    assert.equal(promoted.ok, true);
    assert.equal(promoted.agentId, "agent-2");
    assert.equal(promoted.bound, true);
    assert.equal(promoted.archivedSource, true);
    assert.deepEqual(archivedIds, ["agent-1"]);
    // Old background record removed because routing now goes through chatWorkspaces[chatId].agentId
    assert.equal(router.getAgentIdForChat("chat-proj"), null);

    const archived = router.listArchivedSessions("chat-proj");
    assert.equal(archived.length, 1);
    assert.equal(existsSync(archived[0].transcriptPath), true);

    const fgCall = createdCalls[1];
    assert.equal(fgCall.background, false);
    assert.equal(fgCall.labels?.["lark-inbox/assistant"], "true");
    assert.equal(fgCall.labels?.["lark-inbox/chat-id"], "chat-proj");
    assert.equal(fgCall.labels?.["lark-inbox/promoted"], "true");
    assert.match(fgCall.prompt ?? "", /并已将该飞书会话绑定到当前会话/);
    assert.match(fgCall.prompt ?? "", /lark_ask_chat/);
  });

  it("uses fallback inbox context when there is no source background agent timeline", async () => {
    const larkxHome = makeTempDir("lark-promote-fb-home-");
    const workDir = makeTempDir("lark-promote-fb-work-");
    const settings = makeSettings(larkxHome, workDir);
    const paths = resolvePaths(settings);

    const { fakePaseo, createdCalls } = makeFakePaseo({});
    const router = new ChatAgentRouter(paths.chatAgentsPath);
    router.attachPaseo(fakePaseo);

    const promoted = await router.promoteChatToForeground({
      chatId: "chat-fallback",
      chatName: "张三",
      bindChat: false,
      fallbackContext: "张三: 帮我看看这个 PR 的测试为什么挂了",
      settings,
      paths,
    });

    assert.equal(promoted.ok, true);
    assert.equal(promoted.agentId, "agent-1");
    assert.equal(promoted.title, "跟进 · 张三");
    assert.equal(createdCalls[0].background, false);
    assert.match(createdCalls[0].prompt ?? "", /帮我看看这个 PR 的测试为什么挂了/);
  });

  it("overrides target cwd and drops inherited workspaceId when explicit cwd is provided", async () => {
    const larkxHome = makeTempDir("lark-promote-cwd-home-");
    const defaultDir = makeTempDir("lark-promote-default-");
    const oldBoundDir = makeTempDir("lark-promote-old-");
    const customDir = makeTempDir("lark-promote-custom-");

    const settings = larkInboxSettings.schema.parse({
      larkxHome,
      defaultProvider: "codex/gpt-6.2-sol",
      defaultWorkspaceCwd: defaultDir,
      sessionMode: "per_chat_background",
      chatWorkspaces: {
        "chat-override": {
          projectId: "proj-old",
          workspaceId: "ws-old",
          agentId: "",
          cwd: oldBoundDir,
          label: "旧项目",
        },
      },
    });
    const paths = resolvePaths(settings);

    let workspaceCreateCalled = false;
    const { fakePaseo, createdCalls } = makeFakePaseo({});
    (fakePaseo as unknown as Record<string, unknown>).workspaces = {
      ref: () => ({
        agents: {
          create: async () => {
            workspaceCreateCalled = true;
            return { id: "ws-agent" };
          },
        },
      }),
    };

    const router = new ChatAgentRouter(paths.chatAgentsPath);
    router.attachPaseo(fakePaseo);

    const promoted = await router.promoteChatToForeground({
      chatId: "chat-override",
      chatName: "研发群",
      bindChat: false,
      cwd: customDir,
      settings,
      paths,
    });

    assert.equal(promoted.ok, true);
    assert.equal(workspaceCreateCalled, false);
    assert.equal(promoted.cwd, customDir);
    assert.equal(promoted.workspaceId, null);
    assert.equal(createdCalls[0].cwd, customDir);
  });

  it("explicitly creates a titled foreground workspace so workspace and tab titles stay in sync", async () => {
    const larkxHome = makeTempDir("lark-promote-titled-home-");
    const workDir = makeTempDir("lark-promote-titled-work-");
    const settings = makeSettings(larkxHome, workDir);
    const paths = resolvePaths(settings);

    const workspaceCreateCalls: Array<{
      source?: { kind: string; path?: string };
      title?: string;
      background?: boolean;
    }> = [];
    const workspaceAgentCreateCalls: CreatedAgentCall[] = [];

    const { fakePaseo, createdCalls } = makeFakePaseo({});
    (fakePaseo as unknown as Record<string, unknown>).workspaces = {
      create: async (opts: {
        source?: { kind: string; path?: string };
        title?: string;
        background?: boolean;
      }) => {
        workspaceCreateCalls.push(opts);
        return {
          id: "wks-titled-1",
          agents: {
            create: async (agentOpts: CreatedAgentCall) => {
              workspaceAgentCreateCalls.push(agentOpts);
              return { id: "agent-ws-1", workspaceId: "wks-titled-1" };
            },
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        };
      },
    };

    const router = new ChatAgentRouter(paths.chatAgentsPath);
    router.attachPaseo(fakePaseo);

    const promoted = await router.promoteChatToForeground({
      chatId: "chat-titled",
      chatName: "苏建誉",
      title: "跟进 · 苏建誉",
      bindChat: true,
      settings,
      paths,
    });

    assert.equal(promoted.ok, true);
    assert.equal(promoted.agentId, "agent-ws-1");
    assert.equal(promoted.title, "跟进 · 苏建誉");
    assert.equal(promoted.workspaceId, null);
    assert.equal(createdCalls.length, 0);
    assert.equal(workspaceCreateCalls.length, 1);
    assert.deepEqual(workspaceCreateCalls[0], {
      source: { kind: "directory", path: workDir },
      title: "跟进 · 苏建誉",
      background: false,
    });
    assert.equal(workspaceAgentCreateCalls.length, 1);
    assert.equal(workspaceAgentCreateCalls[0].title, "跟进 · 苏建誉");
    assert.equal(workspaceAgentCreateCalls[0].background, false);
  });

  it("syncs workspace title via setTitle when falling back to agents.create", async () => {
    const larkxHome = makeTempDir("lark-promote-settitle-home-");
    const workDir = makeTempDir("lark-promote-settitle-work-");
    const settings = makeSettings(larkxHome, workDir);
    const paths = resolvePaths(settings);

    const setTitleCalls: Array<{ workspaceId: string; title: string | null }> = [];
    const { fakePaseo } = makeFakePaseo({});
    fakePaseo.agents.create = (async () => ({
      id: "agent-fb-1",
      workspaceId: "wks-implicit-1",
    })) as unknown as typeof fakePaseo.agents.create;
    (fakePaseo as unknown as Record<string, unknown>).workspaces = {
      ref: (workspaceId: string) => ({
        setTitle: async (title: string | null) => {
          setTitleCalls.push({ workspaceId, title });
          return { title };
        },
      }),
    };

    const router = new ChatAgentRouter(paths.chatAgentsPath);
    router.attachPaseo(fakePaseo);

    const promoted = await router.promoteChatToForeground({
      chatId: "chat-fb-title",
      chatName: "排查群",
      title: "跟进 · 排查群",
      bindChat: false,
      settings,
      paths,
    });

    assert.equal(promoted.ok, true);
    assert.deepEqual(setTitleCalls, [
      { workspaceId: "wks-implicit-1", title: "跟进 · 排查群" },
    ]);
  });

  it("invokes onStaleBoundAgent and skips stale bound foreground agent on subsequent sends", async () => {
    const larkxHome = makeTempDir("lark-stale-home-");
    const workDir = makeTempDir("lark-stale-work-");
    const settings = larkInboxSettings.schema.parse({
      larkxHome,
      defaultProvider: "codex/gpt-6.2-sol",
      defaultWorkspaceCwd: workDir,
      sessionMode: "per_chat_background",
      chatWorkspaces: {
        "chat-bound": {
          projectId: "proj-1",
          workspaceId: "",
          agentId: "agent-archived-fg",
          cwd: workDir,
          label: "跟进 · 项目群",
        },
      },
    });
    const paths = resolvePaths(settings);

    const sendAttempts: string[] = [];
    const { fakePaseo, createdCalls } = makeFakePaseo({});
    const origRef = fakePaseo.agents.ref.bind(fakePaseo.agents);
    fakePaseo.agents.ref = ((agentId: string) => {
      const base = origRef(agentId);
      return {
        ...base,
        send: async () => {
          sendAttempts.push(agentId);
          if (agentId === "agent-archived-fg") {
            throw new Error("Agent is archived");
          }
        },
      };
    }) as typeof fakePaseo.agents.ref;

    const router = new ChatAgentRouter(paths.chatAgentsPath);
    router.attachPaseo(fakePaseo);

    const staleSet = new Set<string>();
    const staleEvents: Array<{ chatId: string; agentId: string; reason: string }> = [];

    // First send hits the archived bound agent, triggers onStaleBoundAgent, and falls back
    const first = await router.sendToChat({
      chatId: "chat-bound",
      chatName: "项目群",
      prompt: "第一条消息",
      settings,
      paths,
      isBoundAgentStale: (id) => staleSet.has(id),
      onStaleBoundAgent: (chatId, agentId, reason) => {
        staleSet.add(agentId);
        staleEvents.push({ chatId, agentId, reason });
      },
    });
    assert.equal(first.ok, true);
    assert.equal(first.agentId, "agent-1");
    assert.equal(createdCalls[0].cwd, workDir);
    assert.equal(staleEvents.length, 1);
    assert.equal(staleEvents[0].agentId, "agent-archived-fg");
    assert.deepEqual(sendAttempts, ["agent-archived-fg"]);

    // Second send skips the stale bound agent directly and routes to the fallback session
    const second = await router.sendToChat({
      chatId: "chat-bound",
      chatName: "项目群",
      prompt: "第二条消息",
      settings,
      paths,
      isBoundAgentStale: (id) => staleSet.has(id),
      onStaleBoundAgent: () => {
        assert.fail("should not retry already-stale bound agent");
      },
    });
    assert.equal(second.ok, true);
    assert.equal(second.agentId, "agent-1");
    assert.deepEqual(sendAttempts, ["agent-archived-fg", "agent-1"]);
  });

  it("prunes stale bound agentIds while preserving project/cwd bindings and removing agent-only bindings", () => {
    const map = {
      "chat-with-project": {
        projectId: "proj-a",
        workspaceId: "",
        agentId: "agent-dead",
        cwd: "/repo/app-a",
        label: "跟进 · 项目A群",
      },
      "chat-agent-only": {
        projectId: "",
        workspaceId: "",
        agentId: "agent-dead",
        cwd: "",
        label: "跟进 · 张三",
      },
      "chat-alive": {
        projectId: "",
        workspaceId: "",
        agentId: "agent-live",
        cwd: "/repo/app-b",
        label: "跟进 · 李四",
      },
    };

    const pruned = pruneStaleBoundAgentsFromChatWorkspaces(map, ["agent-dead"]);
    assert.equal(pruned.changed, true);
    assert.deepEqual(pruned.clearedChatIds.sort(), ["chat-agent-only", "chat-with-project"]);
    assert.deepEqual(pruned.nextMap["chat-with-project"], {
      projectId: "proj-a",
      workspaceId: "",
      agentId: "",
      cwd: "/repo/app-a",
      label: "app-a",
    });
    assert.equal(pruned.nextMap["chat-agent-only"], undefined);
    assert.deepEqual(pruned.nextMap["chat-alive"], map["chat-alive"]);

    assert.equal(stripStaleBoundAgent(map["chat-agent-only"], ["agent-dead"]), null);
  });
});
