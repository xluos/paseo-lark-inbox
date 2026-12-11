import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  buildChannelModePatch,
  larkInboxSettings,
  resolveChannelModes,
} from "../../shared/contracts";
import { matchesMessageTriggerRules } from "../bridge";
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

describe("unified channel handling modes (DM & Group)", () => {
  const makeGroupMsg = (chatId: string) => ({
    chatType: "group" as const,
    chatId,
    senderId: "u_colleague",
    senderName: "邓川",
    content: "@张明 看一下这个",
    atMe: true,
    atMeDirect: true,
    atAll: false,
  });

  const makeDmMsg = (chatId: string) => ({
    chatType: "p2p" as const,
    chatId,
    senderId: "u_colleague",
    senderName: "胡雅蓉",
    content: "在吗",
    atMe: false,
    atMeDirect: false,
    atAll: false,
  });

  it("ignores non-whitelisted groups completely under allowlist_auto while keeping all DMs active", () => {
    const settings = larkInboxSettings.schema.parse({
      ...buildChannelModePatch("all_auto", "allowlist_auto"),
      autoReplyChatIds: "g_allowed",
    });

    // Non-whitelisted group: NOT triggered at all (0 tokens, no inbox draft, no notification)
    assert.equal(matchesMessageTriggerRules(settings, makeGroupMsg("g_other"), false, false), false);

    // Whitelisted group: triggered AND auto-replied
    assert.equal(matchesMessageTriggerRules(settings, makeGroupMsg("g_allowed"), false, false), true);
    assert.equal(
      evaluateAutoReply(settings, {
        chatId: "g_allowed",
        chatType: "group",
        suggestedAction: "reply",
        decision: "auto_answer",
        confidence: "high",
        messages: [],
      }).allow,
      true,
    );

    // Any DM: triggered AND auto-replied
    assert.equal(matchesMessageTriggerRules(settings, makeDmMsg("dm_1"), false, false), true);
    assert.equal(
      evaluateAutoReply(settings, {
        chatId: "dm_1",
        chatType: "p2p",
        suggestedAction: "reply",
        decision: "auto_answer",
        confidence: "high",
        messages: [],
      }).allow,
      true,
    );
  });

  it("supports all_allowlist_auto, allowlist_confirm, and off modes accurately", () => {
    const allAllowAuto = larkInboxSettings.schema.parse({
      ...buildChannelModePatch("off", "all_allowlist_auto"),
      autoReplyChatIds: "g_allowed",
    });
    assert.equal(matchesMessageTriggerRules(allAllowAuto, makeDmMsg("dm_1"), false, false), false);
    assert.equal(matchesMessageTriggerRules(allAllowAuto, makeGroupMsg("g_other"), false, false), true);
    assert.equal(
      evaluateAutoReply(allAllowAuto, {
        chatId: "g_other",
        chatType: "group",
        suggestedAction: "reply",
        decision: "auto_answer",
        confidence: "high",
        messages: [],
      }).allow,
      false,
    );
    assert.equal(
      evaluateAutoReply(allAllowAuto, {
        chatId: "g_allowed",
        chatType: "group",
        suggestedAction: "reply",
        decision: "auto_answer",
        confidence: "high",
        messages: [],
      }).allow,
      true,
    );

    const allowConfirm = larkInboxSettings.schema.parse({
      ...buildChannelModePatch("all_confirm", "allowlist_confirm"),
      autoReplyChatIds: "g_allowed",
    });
    assert.equal(matchesMessageTriggerRules(allowConfirm, makeGroupMsg("g_other"), false, false), false);
    assert.equal(matchesMessageTriggerRules(allowConfirm, makeGroupMsg("g_allowed"), false, false), true);
    assert.equal(
      evaluateAutoReply(allowConfirm, {
        chatId: "g_allowed",
        chatType: "group",
        suggestedAction: "reply",
        decision: "auto_answer",
        confidence: "high",
        messages: [],
      }).allow,
      false,
    );
  });

  it("migrates legacy autoReplyGroupPolicy=allowlist cleanly to allowlist_auto", () => {
    const legacy = larkInboxSettings.schema.parse({
      autoReplyEnabled: true,
      autoReplyDmPolicy: "all",
      autoReplyGroupPolicy: "allowlist",
      autoReplyChatIds: "g_allowed",
    });
    assert.deepEqual(resolveChannelModes(legacy), { dm: "all_auto", group: "allowlist_auto" });
    assert.equal(matchesMessageTriggerRules(legacy, makeGroupMsg("g_other"), false, false), false);
  });

  it("keeps dmAllowChatIds/dmExcludeChatIds isolated from groupAllowChatIds/groupExcludeChatIds", () => {
    const settings = larkInboxSettings.schema.parse({
      ...buildChannelModePatch("allowlist_auto", "allowlist_auto"),
      dmAllowChatIds: "dm_vip",
      groupAllowChatIds: "g_vip",
    });

    assert.equal(matchesMessageTriggerRules(settings, makeDmMsg("dm_vip"), false, false), true);
    assert.equal(matchesMessageTriggerRules(settings, makeDmMsg("dm_other"), false, false), false);
    assert.equal(matchesMessageTriggerRules(settings, makeGroupMsg("g_vip"), false, false), true);
    assert.equal(matchesMessageTriggerRules(settings, makeGroupMsg("g_other"), false, false), false);
    // Group ID in groupAllowChatIds does not authorize a DM and vice versa
    assert.equal(matchesMessageTriggerRules(settings, makeGroupMsg("dm_vip"), false, false), false);
    assert.equal(matchesMessageTriggerRules(settings, makeDmMsg("g_vip"), false, false), false);

    const excludedSettings = larkInboxSettings.schema.parse({
      ...buildChannelModePatch("all_auto", "all_auto"),
      dmExcludeChatIds: "dm_boss",
      groupExcludeChatIds: "g_prod",
    });
    assert.equal(
      evaluateAutoReply(excludedSettings, {
        chatId: "dm_boss",
        chatType: "p2p",
        suggestedAction: "reply",
        decision: "auto_answer",
        confidence: "high",
        messages: [],
      }).allow,
      false,
    );
    assert.equal(
      evaluateAutoReply(excludedSettings, {
        chatId: "g_prod",
        chatType: "group",
        suggestedAction: "reply",
        decision: "auto_answer",
        confidence: "high",
        messages: [],
      }).allow,
      false,
    );
  });
});

describe("DraftStore quote-chain merge and owner manual reply auto-dismiss", () => {
  it("merges quoted follow-up whose anchor matches previous main-chat latestMsgId into one draft", () => {
    const dir = makeTempDir("lark-topic-merge-");
    const store = new DraftStore(path.join(dir, "state.json"));

    const first = store.upsertPending({
      chatId: "g_trace",
      chatName: "生态运营-trace上报答疑",
      chatType: "group",
      anchor: "",
      latestMsgId: "m_root_1",
      replyMode: "quote",
      messages: [
        {
          msgId: "m_root_1",
          senderId: "u_deng",
          senderName: "邓川",
          content: "增量可以同步，补报用异步",
          timestamp: 1000,
          atMe: false,
        },
      ],
      draftText: "行 了解",
      reasoning: "首次回复",
      suggestedAction: "reply",
      decision: "need_human",
      confidence: "medium",
      agentId: "a1",
    });

    // Someone quotes m_root_1 -> Feishu sets anchor = "m_root_1"
    const second = store.upsertPending({
      chatId: "g_trace",
      chatName: "生态运营-trace上报答疑",
      chatType: "group",
      anchor: "m_root_1",
      latestMsgId: "m_reply_2",
      replyMode: "quote",
      messages: [
        {
          msgId: "m_reply_2",
          senderId: "u_deng",
          senderName: "邓川",
          content: "@张明 具体问下上游平台那边",
          timestamp: 1200,
          atMe: true,
        },
      ],
      draftText: "好嘞 了解，我去问下上游平台那边",
      reasoning: "续聊回复",
      suggestedAction: "reply",
      decision: "need_human",
      confidence: "medium",
      agentId: "a1",
    });

    assert.equal(second.merged, true);
    assert.equal(second.draft.id, first.draft.id);
    assert.equal(second.draft.anchor, "m_root_1");
    assert.equal(store.pendingCount(), 1);
  });

  it("auto-dismisses superseded pending draft when owner replies manually in Feishu", () => {
    const dir = makeTempDir("lark-owner-dismiss-");
    const store = new DraftStore(path.join(dir, "state.json"));

    store.upsertPending({
      chatId: "g_trace",
      chatName: "生态运营-trace上报答疑",
      chatType: "group",
      anchor: "",
      latestMsgId: "m_root_1",
      replyMode: "quote",
      messages: [
        {
          msgId: "m_root_1",
          senderId: "u_deng",
          senderName: "邓川",
          content: "增量可以同步",
          timestamp: 1000,
          atMe: false,
        },
      ],
      draftText: "行 了解",
      reasoning: "首次回复",
      suggestedAction: "reply",
      decision: "need_human",
      confidence: "medium",
      agentId: "a1",
    });
    assert.equal(store.pendingCount(), 1);

    // Owner manually quotes m_root_1 -> anchor becomes "m_root_1", parentId="m_root_1"
    const dismissed = store.dismissSupersededByOwnerReply("g_trace", "m_root_1", "m_root_1");
    assert.equal(dismissed, 1);
    assert.equal(store.pendingCount(), 0);
  });

  it("auto-dismisses pending DM and normal-group quoted drafts when owner replies directly without quoting", () => {
    const dir = makeTempDir("lark-owner-direct-dismiss-");
    const store = new DraftStore(path.join(dir, "state.json"));

    store.upsertPending({
      chatId: "dm_alice",
      chatName: "Alice",
      chatType: "p2p",
      anchor: "m_quote_root",
      latestMsgId: "m_dm_1",
      replyMode: "direct",
      messages: [
        {
          msgId: "m_dm_1",
          senderId: "u_alice",
          senderName: "Alice",
          content: "帮我看下这个",
          timestamp: 1000,
          atMe: false,
        },
      ],
      draftText: "我看下",
      reasoning: "私聊咨询",
      suggestedAction: "reply",
      agentId: "a1",
    });

    store.upsertPending({
      chatId: "g_normal",
      chatName: "研发群",
      chatType: "group",
      anchor: "m_grp_root",
      latestMsgId: "m_grp_2",
      replyMode: "quote",
      messages: [
        {
          msgId: "m_grp_2",
          senderId: "u_bob",
          senderName: "Bob",
          content: "@我 这个今天能发吗",
          timestamp: 1000,
          atMe: true,
        },
      ],
      draftText: "可以发",
      reasoning: "群内确认",
      suggestedAction: "reply",
      agentId: "a2",
    });

    store.upsertPending({
      chatId: "tg_topic",
      chatName: "话题群",
      chatType: "topic_group",
      anchor: "topic_A",
      latestMsgId: "m_t1",
      replyMode: "thread",
      messages: [],
      draftText: "好的",
      reasoning: "",
      suggestedAction: "reply",
      agentId: "a3",
    });

    // Owner sends a direct reply in DM (no anchor) -> dismisses DM quoted draft
    assert.equal(store.dismissSupersededByOwnerReply("dm_alice", "", ""), 1);
    // Owner sends a direct reply in normal group (no anchor) -> dismisses normal group quoted draft
    assert.equal(store.dismissSupersededByOwnerReply("g_normal", "", ""), 1);
    // Owner sends a message in topic_group main/other topic -> does NOT dismiss unrelated topic_A
    assert.equal(store.dismissSupersededByOwnerReply("tg_topic", "topic_B", ""), 0);
    // Owner replies in topic_A -> dismisses topic_A
    assert.equal(store.dismissSupersededByOwnerReply("tg_topic", "topic_A", ""), 1);
    assert.equal(store.pendingCount(), 0);
  });
});
