import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { larkInboxSettings } from "../../shared/contracts";
import { buildHandoffPrompt } from "../bridge";
import { DraftStore, evaluateAutoReply } from "../store";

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

describe("smart auto-reply decision gating & anti-loop protection", () => {
  const baseDraft = {
    chatId: "75111222",
    chatType: "p2p" as const,
    suggestedAction: "reply" as const,
    messages: [
      {
        msgId: "m1",
        senderId: "u1",
        senderName: "汪睿麟",
        content: "接口报错了帮看下",
        timestamp: 1700000000,
        atMe: false,
      },
    ],
  };

  it("gates auto_answer by confidence threshold", () => {
    const highOnly = larkInboxSettings.schema.parse({
      autoReplyEnabled: true,
      autoReplyMode: "smart",
      autoReplyScope: "dm_only",
      autoReplyMinConfidence: "high",
    });

    assert.equal(
      evaluateAutoReply(highOnly, { ...baseDraft, decision: "auto_answer", confidence: "high" }).allow,
      true,
    );
    assert.equal(
      evaluateAutoReply(highOnly, { ...baseDraft, decision: "auto_answer", confidence: "medium" }).allow,
      false,
    );
    assert.equal(
      evaluateAutoReply(highOnly, { ...baseDraft, decision: "auto_answer", confidence: "low" }).allow,
      false,
    );

    const mediumAllowed = larkInboxSettings.schema.parse({
      autoReplyEnabled: true,
      autoReplyMode: "smart",
      autoReplyScope: "dm_only",
      autoReplyMinConfidence: "medium",
    });
    assert.equal(
      evaluateAutoReply(mediumAllowed, { ...baseDraft, decision: "auto_answer", confidence: "medium" }).allow,
      true,
    );
    assert.equal(
      evaluateAutoReply(mediumAllowed, { ...baseDraft, decision: "auto_answer", confidence: "low" }).allow,
      false,
    );
  });

  it("gates collect_info by toggle and max follow-up cap", () => {
    const settings = larkInboxSettings.schema.parse({
      autoReplyEnabled: true,
      autoReplyMode: "smart",
      autoReplyScope: "dm_only",
      autoReplyAllowCollectInfo: true,
      autoReplyMaxFollowUps: 2,
    });

    assert.equal(
      evaluateAutoReply(
        settings,
        { ...baseDraft, decision: "collect_info", confidence: "low" },
        { recentFollowUps: 0, alreadyHandoffAcked: false },
      ).allow,
      true,
    );
    assert.equal(
      evaluateAutoReply(
        settings,
        { ...baseDraft, decision: "collect_info", confidence: "low" },
        { recentFollowUps: 1, alreadyHandoffAcked: false },
      ).allow,
      true,
    );
    assert.equal(
      evaluateAutoReply(
        settings,
        { ...baseDraft, decision: "collect_info", confidence: "low" },
        { recentFollowUps: 2, alreadyHandoffAcked: false },
      ).allow,
      false,
    );

    const disabled = larkInboxSettings.schema.parse({
      autoReplyEnabled: true,
      autoReplyMode: "smart",
      autoReplyScope: "dm_only",
      autoReplyAllowCollectInfo: false,
    });
    assert.equal(
      evaluateAutoReply(disabled, { ...baseDraft, decision: "collect_info", confidence: "low" }).allow,
      false,
    );
  });

  it("disables handoff_ack by default and instructs AI not to send placeholder replies", () => {
    const defaults = larkInboxSettings.schema.parse({
      autoReplyEnabled: true,
      autoReplyMode: "smart",
      autoReplyScope: "dm_only",
    });
    assert.equal(defaults.autoReplyAllowHandoffAck, false);
    assert.equal(
      evaluateAutoReply(
        defaults,
        { ...baseDraft, decision: "handoff_ack", confidence: "low" },
        { recentFollowUps: 0, alreadyHandoffAcked: false },
      ).allow,
      false,
    );

    const prompt = buildHandoffPrompt(
      [
        {
          id: 1,
          msgId: "m1",
          chatId: "75111222",
          chatName: "杨嘉莹",
          chatType: "p2p",
          chatTypeNum: 1,
          scope: "dm",
          anchor: "",
          rootId: "",
          parentId: "",
          senderId: "u2",
          senderName: "杨嘉莹",
          msgType: 4,
          msgTypeName: "TEXT",
          content: "这个排期你什么时候能定下来？",
          contentData: "",
          createTime: 1700000000,
          direction: "in",
          position: 1,
          atMe: false,
          atMeDirect: false,
          atAll: false,
          mentionsOthers: false,
        },
      ],
      "direct",
      null,
      defaults,
    );
    assert.match(prompt, /转达真人占位兜底：已关闭/);
    assert.match(prompt, /严禁选 `handoff_ack`/);
    assert.match(prompt, /稍等/);
  });

  it("allows handoff_ack once per topic and blocks duplicates and need_human", () => {
    const settings = larkInboxSettings.schema.parse({
      autoReplyEnabled: true,
      autoReplyMode: "smart",
      autoReplyScope: "dm_only",
      autoReplyAllowHandoffAck: true,
    });

    assert.equal(
      evaluateAutoReply(
        settings,
        { ...baseDraft, decision: "handoff_ack", confidence: "low" },
        { recentFollowUps: 0, alreadyHandoffAcked: false },
      ).allow,
      true,
    );
    assert.equal(
      evaluateAutoReply(
        settings,
        { ...baseDraft, decision: "handoff_ack", confidence: "low" },
        { recentFollowUps: 0, alreadyHandoffAcked: true },
      ).allow,
      false,
    );
    assert.equal(
      evaluateAutoReply(settings, { ...baseDraft, decision: "need_human", confidence: "low" }).allow,
      false,
    );
    assert.equal(
      evaluateAutoReply(settings, { ...baseDraft, decision: "ignore", confidence: "high" }).allow,
      false,
    );
  });

  it("tracks consecutive follow-ups and handoff_ack in DraftStore and resets after manual reply", () => {
    const dir = makeTempDir("smart-store-");
    const store = new DraftStore(path.join(dir, "state.json"));

    const addSent = (decision: "collect_info" | "handoff_ack" | "auto_answer", autoReplied: boolean) => {
      const { draft } = store.upsertPending({
        chatId: "75111222",
        chatName: "汪睿麟",
        chatType: "p2p",
        anchor: "",
        latestMsgId: `m-${Math.random()}`,
        replyMode: "direct",
        messages: baseDraft.messages,
        draftText: "测试",
        reasoning: "理由",
        suggestedAction: "reply",
        decision,
        confidence: "low",
        agentId: "a1",
      });
      store.markSent(draft.id, { sentResult: "ok", autoReplied });
    };

    addSent("collect_info", true);
    addSent("collect_info", true);
    let state = store.getGroupAutoReplyState("75111222", "");
    assert.equal(state.recentFollowUps, 2);
    assert.equal(state.alreadyHandoffAcked, false);

    addSent("handoff_ack", true);
    state = store.getGroupAutoReplyState("75111222", "");
    assert.equal(state.alreadyHandoffAcked, true);

    // Owner steps in with a manual reply -> resets counters cleanly
    addSent("auto_answer", false);
    state = store.getGroupAutoReplyState("75111222", "");
    assert.equal(state.recentFollowUps, 0);
    assert.equal(state.alreadyHandoffAcked, false);
  });

  it("supports independent DM=all + Group=allowlist policies and exclude list", () => {
    const settings = larkInboxSettings.schema.parse({
      autoReplyEnabled: true,
      autoReplyMode: "smart",
      autoReplyDmPolicy: "all",
      autoReplyGroupPolicy: "allowlist",
      autoReplyChatIds: "7702323406804421904",
      autoReplyExcludeChats: "75111999",
    });

    // Normal DM -> allowed
    assert.equal(
      evaluateAutoReply(settings, {
        ...baseDraft,
        chatId: "75111222",
        chatType: "p2p",
        decision: "auto_answer",
        confidence: "high",
      }).allow,
      true,
    );

    // Excluded DM -> blocked even though dmPolicy=all
    assert.equal(
      evaluateAutoReply(settings, {
        ...baseDraft,
        chatId: "75111999",
        chatType: "p2p",
        decision: "auto_answer",
        confidence: "high",
      }).allow,
      false,
    );

    // Whitelisted group -> allowed!
    assert.equal(
      evaluateAutoReply(settings, {
        ...baseDraft,
        chatId: "7702323406804421904",
        chatType: "group",
        decision: "auto_answer",
        confidence: "high",
      }).allow,
      true,
    );

    // Non-whitelisted group -> blocked!
    assert.equal(
      evaluateAutoReply(settings, {
        ...baseDraft,
        chatId: "7702323406804499999",
        chatType: "group",
        decision: "auto_answer",
        confidence: "high",
      }).allow,
      false,
    );
  });
});
