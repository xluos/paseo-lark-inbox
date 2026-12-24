import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { larkInboxSettings } from "../../shared/contracts";
import { buildHandoffPrompt, buildInquiryReplyPrompt } from "../bridge";
import { ChatAgentRouter } from "../chat-agents";
import { resolvePaths } from "../paths";
import {
  canCoalesceQueuedPrompt,
  coalesceFeishuPrompts,
  isExternalFeishuHandoffPrompt,
  parseFeishuPromptEnvelope,
} from "../queue-coalesce";
import type { RawLarkMessage } from "../sqlite-reader";
import { ExternalTurnGuard } from "../tools";

const tempDirs: string[] = [];

function makeTempDir(prefix = "paseo-lark-coalesce-"): string {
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

function makeRawMsg(partial: Partial<RawLarkMessage> & { msgId: string; content: string; createTime: number }): RawLarkMessage {
  return {
    id: 1,
    chatId: "dm_lidan",
    chatName: "李丹",
    chatType: "p2p",
    chatTypeNum: 1,
    scope: "",
    anchor: "",
    rootId: "",
    parentId: "",
    senderId: "u_lidan",
    senderName: "李丹",
    msgType: 4,
    msgTypeName: "TEXT",
    contentData: "",
    position: 1,
    direction: "in",
    atMe: false,
    atMeDirect: false,
    atAll: false,
    mentionsOthers: false,
    ...partial,
  };
}

describe("queue coalescing, tiered steer/queue delivery, and queued ExternalTurnGuard", () => {
  it("merges consecutive handoff prompts for the same chatId+anchor, deduplicates msg_id, and separates different chats/anchors/kinds", () => {
    const m1 = makeRawMsg({ msgId: "m1", content: "第一条问题", createTime: 1700000100 });
    const m2 = makeRawMsg({ msgId: "m2", content: "第二条补充截图", createTime: 1700000160 });
    const m3 = makeRawMsg({ msgId: "m3", content: "第三条追问", createTime: 1700000220 });
    const otherChat = makeRawMsg({
      msgId: "m_shansi",
      chatId: "dm_shansi",
      chatName: "单思",
      senderId: "u_shansi",
      senderName: "单思",
      content: "帮看下这个接口",
      createTime: 1700000180,
    });
    const otherAnchor = makeRawMsg({
      msgId: "m_topic",
      anchor: "topic_root_2",
      content: "另一话题",
      createTime: 1700000190,
    });

    const p1 = buildHandoffPrompt([m1], "quote", null);
    const p2 = buildHandoffPrompt([m2], "quote", null);
    const p3 = buildHandoffPrompt([m3], "quote", null);
    const pShansi = buildHandoffPrompt([otherChat], "quote", null);
    const pTopic = buildHandoffPrompt([otherAnchor], "thread", null);

    const env3 = parseFeishuPromptEnvelope(p3)!;
    assert.equal(env3.kind, "handoff");
    assert.equal(env3.chatId, "dm_lidan");
    assert.equal(env3.anchor, "");
    assert.equal(isExternalFeishuHandoffPrompt(p3), true);

    assert.equal(canCoalesceQueuedPrompt(p1, env3), true);
    assert.equal(canCoalesceQueuedPrompt(pShansi, env3), false);
    assert.equal(canCoalesceQueuedPrompt(pTopic, env3), false);

    // Coalesce p1 + p2 (and duplicate m2) into p3, ignoring non-matching prompts
    const merged = coalesceFeishuPrompts([p1, pShansi, p2, p2, pTopic], p3);
    assert.equal(merged.coalescedCount, 3);
    assert.equal(merged.totalMessages, 3);
    assert.match(merged.mergedPrompt, /收到同一个飞书会话\/话题连续发来的 3 条新消息/);
    assert.match(merged.mergedPrompt, /<feishu_messages count="3">/);
    assert.ok(merged.mergedPrompt.indexOf("第一条问题") < merged.mergedPrompt.indexOf("第二条补充截图"));
    assert.ok(merged.mergedPrompt.indexOf("第二条补充截图") < merged.mergedPrompt.indexOf("第三条追问"));
    assert.equal(merged.mergedPrompt.includes("帮看下这个接口"), false);
  });

  it("coalesces consecutive inquiry reply prompts without mixing with handoff prompts", () => {
    const inq = {
      id: "inq_1",
      originAgentId: "fg_1",
      chatId: "dm_lidan",
      chatName: "李丹",
      chatType: "p2p" as const,
      anchor: "",
      sentMsgId: "sent_1",
      questionText: "推 PPE 了帮看下",
      createdAt: 1700000000000,
      expiresAt: 1700172800000,
      replyCount: 0,
    };
    const r1 = buildInquiryReplyPrompt(inq, [
      makeRawMsg({ msgId: "r1", content: "视频发你了", createTime: 1700000100 }),
    ]);
    const r2 = buildInquiryReplyPrompt(inq, [
      makeRawMsg({ msgId: "r2", content: "搜索不能滑走哦", createTime: 1700000130 }),
    ]);
    const handoffSameChat = buildHandoffPrompt(
      [makeRawMsg({ msgId: "h1", content: "普通消息", createTime: 1700000120 })],
      "quote",
      null,
    );

    const env2 = parseFeishuPromptEnvelope(r2)!;
    assert.equal(env2.kind, "inquiry");
    assert.equal(isExternalFeishuHandoffPrompt(r2), false);
    assert.equal(canCoalesceQueuedPrompt(handoffSameChat, env2), false);

    const merged = coalesceFeishuPrompts([r1, handoffSameChat], r2);
    assert.equal(merged.coalescedCount, 1);
    assert.equal(merged.totalMessages, 2);
    assert.match(merged.mergedPrompt, /<feishu_inquiry_replies count="2">/);
    assert.match(merged.mergedPrompt, /视频发你了/);
    assert.match(merged.mergedPrompt, /搜索不能滑走哦/);
  });

  it("coalesces same-chat queued items atomically in ChatAgentRouter, uses queue for foreground and steer for background assistants", async () => {
    const dir = makeTempDir();
    const settings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      sessionMode: "per_chat_background",
      defaultProvider: "antigravity/gemini-4-neon",
      defaultWorkspaceCwd: dir,
      chatWorkspaces: {
        dm_bound: {
          projectId: "",
          workspaceId: "",
          agentId: "fg_bound_1",
          cwd: dir,
          label: "Bound FG",
        },
      },
    });
    const paths = resolvePaths(settings);
    const router = new ChatAgentRouter(paths.chatAgentsPath);

    type QueuedItem = { id: string; seq: number; enqueuedAt: string; text: string };
    const queues = new Map<string, QueuedItem[]>();
    const statuses = new Map<string, string>([
      ["fg_biz_1", "running"],
      ["fg_bound_1", "running"],
      ["bg_chat_1", "running"],
    ]);
    const sentLog: Array<{ agentId: string; behavior?: string; text: string }> = [];
    let seqCounter = 1;
    let blockWithdrawId = "";

    const mockPaseo = {
      agents: {
        ref: (agentId: string) => ({
          id: agentId,
          status: statuses.get(agentId) ?? "idle",
          current: () => ({ id: agentId, status: statuses.get(agentId) ?? "idle" }),
          refresh: async () => ({ agent: { id: agentId, status: statuses.get(agentId) ?? "idle" } }),
          queue: {
            list: async () => ({ held: false, items: [...(queues.get(agentId) ?? [])] }),
            withdraw: async (messageId: string) => {
              if (messageId === blockWithdrawId) {
                return { withdrawn: false as const, reason: "already_dispatching" as const };
              }
              const list = queues.get(agentId) ?? [];
              const idx = list.findIndex((x) => x.id === messageId);
              if (idx < 0) return { withdrawn: false as const, reason: "not_found" as const };
              const [item] = list.splice(idx, 1);
              queues.set(agentId, list);
              return { withdrawn: true as const, item };
            },
          },
          send: async (text: string, opts?: { activeTurnBehavior?: string }) => {
            sentLog.push({ agentId, behavior: opts?.activeTurnBehavior, text });
            if (statuses.get(agentId) === "running" && opts?.activeTurnBehavior === "queue") {
              const list = queues.get(agentId) ?? [];
              list.push({
                id: `q_${seqCounter}`,
                seq: seqCounter,
                enqueuedAt: new Date().toISOString(),
                text,
              });
              seqCounter += 1;
              queues.set(agentId, list);
            }
          },
        }),
        create: async ({ prompt }: { prompt?: string }) => {
          sentLog.push({ agentId: "bg_chat_1", behavior: "create", text: prompt ?? "" });
          return { id: "bg_chat_1" };
        },
      },
      providers: {
        list: async () => ({ providers: [] }),
      },
    };
    router.attachPaseo(mockPaseo as unknown as Parameters<ChatAgentRouter["attachPaseo"]>[0]);

    // 1. Foreground running session receives 3 messages from 李丹 + 2 from 单思 -> queue shrinks to 2 cards total!
    const l1 = buildHandoffPrompt([makeRawMsg({ msgId: "l1", content: "李丹1", createTime: 100 })], "quote", null);
    const l2 = buildHandoffPrompt([makeRawMsg({ msgId: "l2", content: "李丹2", createTime: 110 })], "quote", null);
    const s1 = buildHandoffPrompt(
      [makeRawMsg({ msgId: "s1", chatId: "dm_shansi", chatName: "单思", senderName: "单思", content: "单思1", createTime: 115 })],
      "quote",
      null,
    );
    const l3 = buildHandoffPrompt([makeRawMsg({ msgId: "l3", content: "李丹3", createTime: 120 })], "quote", null);
    const s2 = buildHandoffPrompt(
      [makeRawMsg({ msgId: "s2", chatId: "dm_shansi", chatName: "单思", senderName: "单思", content: "单思2", createTime: 125 })],
      "quote",
      null,
    );

    const rL1 = await router.sendToAgentById("fg_biz_1", l1, paths);
    assert.equal(rL1.queuedBehindRunningTurn, true);
    assert.equal(rL1.coalescedCount, 0);

    const rL2 = await router.sendToAgentById("fg_biz_1", l2, paths);
    assert.equal(rL2.coalescedCount, 1);

    const rS1 = await router.sendToAgentById("fg_biz_1", s1, paths);
    assert.equal(rS1.coalescedCount, 0);

    const rL3 = await router.sendToAgentById("fg_biz_1", l3, paths);
    assert.equal(rL3.coalescedCount, 1);

    const rS2 = await router.sendToAgentById("fg_biz_1", s2, paths);
    assert.equal(rS2.coalescedCount, 1);

    const finalQueue = queues.get("fg_biz_1") ?? [];
    assert.equal(finalQueue.length, 2, "5 messages from 2 chats must coalesce into exactly 2 queued cards");
    const lidanCard = finalQueue.find((q) => q.text.includes('id="dm_lidan"'))!;
    const shansiCard = finalQueue.find((q) => q.text.includes('id="dm_shansi"'))!;
    assert.match(lidanCard.text, /<feishu_messages count="3">/);
    assert.match(shansiCard.text, /<feishu_messages count="2">/);
    assert.equal(sentLog.every((s) => s.agentId !== "fg_biz_1" || s.behavior === "queue"), true);

    // 2. If withdraw returns already_dispatching, do NOT duplicate its content into the new prompt
    blockWithdrawId = lidanCard.id;
    const l4 = buildHandoffPrompt([makeRawMsg({ msgId: "l4", content: "李丹4", createTime: 130 })], "quote", null);
    const rL4 = await router.sendToAgentById("fg_biz_1", l4, paths);
    assert.equal(rL4.coalescedCount, 0);
    assert.equal(sentLog[sentLog.length - 1].text.includes("李丹1"), false);
    blockWithdrawId = "";

    // 3. Bound foreground session in sendToChat uses queue; dedicated background assistant uses steer
    await router.sendToChat({
      chatId: "dm_bound",
      chatName: "绑定群",
      prompt: l1,
      settings,
      paths,
    });
    assert.equal(sentLog[sentLog.length - 1].behavior, "queue");

    // First sendToChat creates background assistant bg_chat_1; second sendToChat steers it!
    await router.sendToChat({
      chatId: "dm_bg",
      chatName: "后台私聊",
      prompt: l1,
      settings,
      paths,
    });
    await router.sendToChat({
      chatId: "dm_bg",
      chatName: "后台私聊",
      prompt: l2,
      settings,
      paths,
    });
    assert.equal(sentLog[sentLog.length - 1].agentId, "bg_chat_1");
    assert.equal(sentLog[sentLog.length - 1].behavior, "steer");
  });

  it("defers ExternalTurnGuard activation for queued turns behind a running owner turn until agent.turn.before", () => {
    const guard = new ExternalTurnGuard();

    // Agent is currently running an owner turn -> queue 2 distinct external chats (plus 1 coalesced delta=0)
    guard.markQueued("fg_1", 1);
    guard.markQueued("fg_1", 0); // coalesced into existing queued card -> still 1 queued external turn
    guard.markQueued("fg_1", 1); // 2nd distinct chat queued -> 2 queued external turns

    // Running owner turn is NOT blocked!
    assert.equal(guard.isActive("fg_1"), false);
    assert.equal(guard.hasQueued("fg_1"), true);

    // Running owner turn finishes (agent.turn.after calls clear) -> queued turns stay intact
    guard.clear("fg_1");
    assert.equal(guard.isActive("fg_1"), false);
    assert.equal(guard.hasQueued("fg_1"), true);

    // 1st queued external turn starts (agent.turn.before calls promoteQueued)
    assert.equal(guard.promoteQueued("fg_1"), true);
    assert.equal(guard.isActive("fg_1"), true);
    assert.equal(guard.hasQueued("fg_1"), true);

    // 1st external turn ends
    guard.clear("fg_1");
    assert.equal(guard.isActive("fg_1"), false);

    // 2nd queued external turn starts
    assert.equal(guard.promoteQueued("fg_1"), true);
    assert.equal(guard.isActive("fg_1"), true);
    assert.equal(guard.hasQueued("fg_1"), false);

    // 2nd external turn ends -> next owner turn is completely clean
    guard.clear("fg_1");
    assert.equal(guard.promoteQueued("fg_1"), false);
    assert.equal(guard.isActive("fg_1"), false);
  });
});
