import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { larkInboxSettings, type LarkInboxSettings } from "../../shared/contracts";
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
});
