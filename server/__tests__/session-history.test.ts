import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { larkInboxSettings, type LarkInboxSettings } from "../../shared/contracts";
import { ChatAgentRouter } from "../chat-agents";
import { resolvePaths } from "../paths";
import {
  extractCleanTurnsFromTimeline,
  formatCleanTranscriptMarkdown,
  isSessionIdleExpired,
  parseCleanTranscriptMarkdown,
  readCleanTranscriptTurns,
  sanitizeUserTurnText,
  writeCleanTranscriptFile,
} from "../session-history";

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

describe("sessionIdleResetMinutes setting & idle threshold", () => {
  it("defaults to 25 minutes and allows 0 to disable rotation", () => {
    const defaults = larkInboxSettings.schema.parse({});
    assert.equal(defaults.sessionIdleResetMinutes, 25);

    const disabled = larkInboxSettings.schema.parse({ sessionIdleResetMinutes: 0 });
    assert.equal(disabled.sessionIdleResetMinutes, 0);

    assert.throws(() => larkInboxSettings.schema.parse({ sessionIdleResetMinutes: -1 }));
  });

  it("evaluates idle timeout strictly above threshold and disables on 0", () => {
    const base = 1_700_000_000_000;
    assert.equal(isSessionIdleExpired(base, 25, base + 25 * 60_000), false);
    assert.equal(isSessionIdleExpired(base, 25, base + 25 * 60_000 + 1), true);
    assert.equal(isSessionIdleExpired(base, 25, base + 10 * 60_000), false);
    assert.equal(isSessionIdleExpired(base, 0, base + 10 * 60 * 60_000), false);
  });
});

describe("clean transcript noise filtering & markdown round-trip", () => {
  it("filters out tool_call, reasoning, notification, error items and strips handoff boilerplate", () => {
    const handoffPrompt = [
      "收到一条新的飞书消息，请结合上下文起草回复并提交到「飞书收件箱」待主人确认：",
      "",
      "<feishu_messages count=\"1\">",
      "  <feishu_message>",
      "    <chat id=\"oc_123\" name=\"研发联调群\" type=\"group\" anchor=\"\"/>",
      "    <sender id=\"u_1\" name=\"张三\"/>",
      "    <msg_id>om_1</msg_id>",
      "    <at_me>true</at_me>",
      "    <timestamp unix=\"1700000000\">2026-12-04 10:00:00</timestamp>",
      "    <content>IP Wiki 审批接口现在联调好了吗？</content>",
      "  </feishu_message>",
      "</feishu_messages>",
      "",
      "## 处理要求（务必遵守）",
      "1. 主动排查再回复...",
      "",
      "## 该会话近期已归档的历史上下文索引（按需只读查阅）",
      "1. old entry",
    ].join("\n");

    const turns = extractCleanTurnsFromTimeline([
      {
        timestamp: "2026-12-04T02:00:00Z",
        item: { type: "user_message", text: handoffPrompt },
      },
      {
        timestamp: "2026-12-04T02:00:01Z",
        item: { type: "reasoning", text: "Let me check apps.md and run grep..." },
      },
      {
        timestamp: "2026-12-04T02:00:02Z",
        item: { type: "tool_call", name: "shell", input: { cmd: "dev-memory-cli board show" }, output: "raw json" },
      },
      {
        timestamp: "2026-12-04T02:00:03Z",
        item: { type: "notification", level: "info", message: "tool finished" },
      },
      {
        timestamp: "2026-12-04T02:00:04Z",
        item: { type: "error", message: "transient retry" },
      },
      {
        timestamp: "2026-12-04T02:00:05Z",
        item: {
          type: "assistant_message",
          text: "<tool_call>{\"name\":\"lark_upsert_draft\"}</tool_call>\n已排查 ip_wiki 仓库，审批接口已在 PPE 联调通过，预计今天下午提测。",
        },
      },
    ]);

    assert.equal(turns.length, 2);
    assert.equal(turns[0].role, "user");
    assert.equal(turns[0].text, "[2026-12-04 10:00:00] 张三: IP Wiki 审批接口现在联调好了吗？");
    assert.equal(turns[1].role, "assistant");
    assert.equal(turns[1].text, "已排查 ip_wiki 仓库，审批接口已在 PPE 联调通过，预计今天下午提测。");

    const md = formatCleanTranscriptMarkdown(
      {
        chatId: "oc_123",
        chatName: "研发联调群",
        agentId: "agent-1",
        title: "飞书 · 研发联调群",
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_300_000,
        reason: "idle_timeout",
      },
      turns,
    );
    assert.ok(!md.includes("tool_call"));
    assert.ok(!md.includes("处理要求"));

    const parsed = parseCleanTranscriptMarkdown(md);
    assert.deepEqual(parsed, turns);
  });

  it("rejects transcript reads outside chatSessionsDir", () => {
    const baseDir = makeTempDir("lark-sessions-guard-");
    const outsideDir = makeTempDir("lark-outside-");
    const outsideFile = writeCleanTranscriptFile(
      outsideDir,
      {
        chatId: "oc_1",
        chatName: "群",
        agentId: "agent-out",
        title: "外泄测试",
        startedAt: 1,
        endedAt: 2,
        reason: "idle_timeout",
      },
      [{ role: "user", timestamp: "", text: "secret" }],
    );

    assert.deepEqual(readCleanTranscriptTurns(baseDir, outsideFile), []);
  });

  it("strips tool_result blocks from plain user messages", () => {
    const cleaned = sanitizeUserTurnText("请帮我看看 <tool_result>{\"big\":\"noise\"}</tool_result> 进展如何");
    assert.equal(cleaned, "请帮我看看  进展如何");
  });
});

describe("ChatAgentRouter idle timeout rotation, archiving, and capping", () => {
  function createMockPaseo(timelines: Map<string, Array<{ item: unknown; timestamp?: string }>>) {
    let nextId = 1;
    const createdCalls: Array<{ title?: string; prompt?: string; background?: boolean }> = [];
    const sentCalls: Array<{ agentId: string; prompt: string }> = [];
    const archivedIds: string[] = [];

    const paseo = {
      providers: {
        async listModels() {
          return { models: [{ id: "gpt-6.2-sol", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }] }] };
        },
        async listModes() {
          return { modes: [{ id: "full-access", label: "Full Access" }] };
        },
      },
      agents: {
        async create(input: { title?: string; prompt?: string; background?: boolean }) {
          const id = `agent-${nextId++}`;
          createdCalls.push(input);
          return { id };
        },
        ref(agentId: string) {
          return {
            async send(prompt: string) {
              sentCalls.push({ agentId, prompt });
            },
            async archive() {
              archivedIds.push(agentId);
            },
            timeline: {
              async refetch() {
                return {
                  entries: timelines.get(agentId) ?? [],
                  hasOlder: false,
                  startCursor: null,
                };
              },
            },
          };
        },
      },
    } as unknown as PluginHandlerContext["paseo"];

    return { paseo, createdCalls, sentCalls, archivedIds };
  }

  function makeSettings(workDir: string, larkxHome: string, idleMinutes = 25): LarkInboxSettings {
    return larkInboxSettings.schema.parse({
      larkxHome,
      defaultWorkspaceCwd: workDir,
      defaultProvider: "codex/gpt-6.2-sol",
      sessionMode: "per_chat_background",
      sessionIdleResetMinutes: idleMinutes,
    });
  }

  it("reuses session within idle window, rotates past threshold, archives clean transcript, and attaches compact index", async () => {
    const workDir = makeTempDir("lark-work-");
    const larkxHome = makeTempDir("lark-home-");
    let nowMs = 1_700_000_000_000;

    const timelines = new Map<string, Array<{ item: unknown; timestamp?: string }>>();
    const mock = createMockPaseo(timelines);
    const settings = makeSettings(workDir, larkxHome, 25);
    const paths = resolvePaths(settings);

    const router = new ChatAgentRouter(paths.chatAgentsPath, { now: () => nowMs });
    router.attachPaseo(mock.paseo);

    // 1. Initial message creates agent-1
    const first = await router.sendToChat({
      chatId: "oc_alpha",
      chatName: "项目群",
      prompt: "帮我看下接口 A 进度",
      settings,
      paths,
    });
    assert.equal(first.ok, true);
    assert.equal(first.agentId, "agent-1");
    assert.equal(mock.createdCalls.length, 1);
    assert.equal(mock.createdCalls[0].background, true);

    timelines.set("agent-1", [
      { timestamp: "2026-12-04T01:00:00Z", item: { type: "user_message", text: "帮我看下接口 A 进度" } },
      { timestamp: "2026-12-04T01:00:01Z", item: { type: "tool_call", name: "bash", output: "noisy output" } },
      { timestamp: "2026-12-04T01:00:05Z", item: { type: "assistant_message", text: "接口 A 已合入 master 并完成自测。" } },
    ]);

    // 2. Message after 10 minutes reuses agent-1
    nowMs += 10 * 60_000;
    const second = await router.sendToChat({
      chatId: "oc_alpha",
      chatName: "项目群",
      prompt: "那接口 B 呢？",
      settings,
      paths,
    });
    assert.equal(second.ok, true);
    assert.equal(second.agentId, "agent-1");
    assert.equal(mock.sentCalls.length, 1);
    assert.equal(mock.archivedIds.length, 0);

    // 3. Message after 26 minutes rotates to agent-2
    nowMs += 26 * 60_000;
    const third = await router.sendToChat({
      chatId: "oc_alpha",
      chatName: "项目群",
      prompt: "刚才聊的接口 A 什么时候发版？",
      settings,
      paths,
    });
    assert.equal(third.ok, true);
    assert.equal(third.agentId, "agent-2");
    assert.deepEqual(mock.archivedIds, ["agent-1"]);

    // New session prompt must include compact index of archived agent-1
    const rotatedPrompt = mock.createdCalls[1].prompt ?? "";
    assert.ok(rotatedPrompt.includes("agent-1"));
    assert.ok(rotatedPrompt.includes("lark_read_session_history"));
    assert.ok(rotatedPrompt.includes("接口 A"));

    // Persisted archive metadata & clean transcript file exist
    const archivedList = router.listArchivedSessions("oc_alpha");
    assert.equal(archivedList.length, 1);
    assert.equal(archivedList[0].agentId, "agent-1");
    assert.equal(archivedList[0].reason, "idle_timeout");
    assert.equal(archivedList[0].turnCount, 2);
    assert.equal(existsSync(archivedList[0].transcriptPath), true);

    const rawTranscript = readFileSync(archivedList[0].transcriptPath, "utf8");
    assert.ok(rawTranscript.includes("接口 A 已合入 master"));
    assert.ok(!rawTranscript.includes("noisy output"));

    // Reloading router from disk preserves active session and archived sessions
    const reloaded = new ChatAgentRouter(paths.chatAgentsPath, { now: () => nowMs });
    assert.equal(reloaded.getAgentIdForChat("oc_alpha"), "agent-2");
    assert.equal(reloaded.listArchivedSessions("oc_alpha").length, 1);
    assert.equal(reloaded.listArchivedSessions("oc_alpha")[0].agentId, "agent-1");
  });

  it("does not rotate when sessionIdleResetMinutes is 0", async () => {
    const workDir = makeTempDir("lark-work-no-rotate-");
    const larkxHome = makeTempDir("lark-home-no-rotate-");
    let nowMs = 1_700_000_000_000;
    const mock = createMockPaseo(new Map());
    const settings = makeSettings(workDir, larkxHome, 0);
    const paths = resolvePaths(settings);

    const router = new ChatAgentRouter(paths.chatAgentsPath, { now: () => nowMs });
    router.attachPaseo(mock.paseo);

    const first = await router.sendToChat({
      chatId: "oc_keep",
      chatName: "长会话",
      prompt: "第一条",
      settings,
      paths,
    });
    assert.equal(first.agentId, "agent-1");

    nowMs += 4 * 60 * 60_000; // 4 hours later
    const second = await router.sendToChat({
      chatId: "oc_keep",
      chatName: "长会话",
      prompt: "四小时后",
      settings,
      paths,
    });
    assert.equal(second.agentId, "agent-1");
    assert.equal(mock.archivedIds.length, 0);
    assert.equal(router.listArchivedSessions("oc_keep").length, 0);
  });

  it("caps archived sessions per chat to 5 and removes evicted transcript files", async () => {
    const workDir = makeTempDir("lark-work-cap-");
    const larkxHome = makeTempDir("lark-home-cap-");
    let nowMs = 1_700_000_000_000;
    const timelines = new Map<string, Array<{ item: unknown; timestamp?: string }>>();
    const mock = createMockPaseo(timelines);
    const settings = makeSettings(workDir, larkxHome, 25);
    const paths = resolvePaths(settings);

    const router = new ChatAgentRouter(paths.chatAgentsPath, { now: () => nowMs });
    router.attachPaseo(mock.paseo);

    const seenTranscriptPaths = new Map<string, string>();

    for (let i = 1; i <= 8; i += 1) {
      const res = await router.sendToChat({
        chatId: "oc_capped",
        chatName: "高频会话",
        prompt: `第 ${i} 轮讨论主题`,
        settings,
        paths,
      });
      assert.equal(res.ok, true);
      if (res.agentId) {
        timelines.set(res.agentId, [
          { timestamp: new Date(nowMs).toISOString(), item: { type: "user_message", text: `第 ${i} 轮讨论主题` } },
          { timestamp: new Date(nowMs + 1000).toISOString(), item: { type: "assistant_message", text: `第 ${i} 轮结论` } },
        ]);
      }
      for (const s of router.listArchivedSessions("oc_capped")) {
        seenTranscriptPaths.set(s.agentId, s.transcriptPath);
      }
      nowMs += 30 * 60_000;
    }

    const archived = router.listArchivedSessions("oc_capped");
    assert.equal(archived.length, 5);
    assert.deepEqual(
      archived.map((s) => s.agentId),
      ["agent-7", "agent-6", "agent-5", "agent-4", "agent-3"],
    );

    // Oldest two (agent-1, agent-2) must be evicted and their transcript files removed
    const evicted1 = seenTranscriptPaths.get("agent-1");
    const evicted2 = seenTranscriptPaths.get("agent-2");
    assert.ok(evicted1 && !existsSync(evicted1));
    assert.ok(evicted2 && !existsSync(evicted2));

    // Kept 5 files exist on disk
    for (const s of archived) {
      assert.equal(existsSync(s.transcriptPath), true);
    }
  });
});
