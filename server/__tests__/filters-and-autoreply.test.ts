import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { larkInboxSettings } from "../../shared/contracts";
import { matchesMessageTriggerRules } from "../bridge";
import { detectAtMe, detectAtMention, hasAtAllText } from "../sqlite-reader";
import { shouldAutoReply } from "../store";

const AT_META_JSON = JSON.stringify({
  richText: {
    atIds: ["11"],
    elements: { dictionary: { "11": { tag: 5, property: "<19 bytes>" } } },
  },
});

const NO_AT_META_JSON = JSON.stringify({
  richText: {
    elements: { dictionary: { "1": { tag: 1, property: "<10 bytes>" } } },
  },
});

describe("@所有人 / @all detection and filtering", () => {
  it("defaults ignoreAtAll to true and autoReplyScope to allowlist", () => {
    const defaults = larkInboxSettings.schema.parse({});
    assert.equal(defaults.ignoreAtAll, true);
    assert.equal(defaults.autoReplyScope, "allowlist");
  });

  it("matches @所有人 and whole-word @all without false positives", () => {
    assert.equal(hasAtAllText("@所有人 活动来啦"), true);
    assert.equal(hasAtAllText("Hi @all please check"), true);
    assert.equal(hasAtAllText("（@All）重要通知"), true);
    assert.equal(hasAtAllText("@allen 你看下这个问题"), false);
    assert.equal(hasAtAllText("contact user@all.com for help"), false);
    assert.equal(hasAtAllText("发邮件给 @all.com"), false);
  });

  it("distinguishes pure @所有人 from direct @me and combined @所有人 + @me", () => {
    const myNames = new Set(["张明"]);
    const myUid = "700123456";

    // Pure @所有人
    const pureAtAll = detectAtMention("@所有人 抽奖活动来了", AT_META_JSON, myNames, myUid);
    assert.equal(pureAtAll.atAll, true);
    assert.equal(pureAtAll.atMeDirect, false);
    assert.equal(detectAtMe("@所有人 抽奖活动来了", AT_META_JSON, myNames, myUid, { ignoreAtAll: true }), false);
    assert.equal(detectAtMe("@所有人 抽奖活动来了", AT_META_JSON, myNames, myUid, { ignoreAtAll: false }), true);

    // Combined @所有人 + @张明 -> still direct @me
    const combined = detectAtMention("@所有人 @张明 辛苦关注一下", AT_META_JSON, myNames, myUid);
    assert.equal(combined.atAll, true);
    assert.equal(combined.atMeDirect, true);
    assert.equal(detectAtMe("@所有人 @张明 辛苦关注一下", AT_META_JSON, myNames, myUid, { ignoreAtAll: true }), true);

    // Direct @张明 only
    const direct = detectAtMention("@张明 这个接口帮看下", AT_META_JSON, myNames, myUid);
    assert.equal(direct.atAll, false);
    assert.equal(direct.atMeDirect, true);
    assert.equal(detectAtMe("@张明 这个接口帮看下", AT_META_JSON, myNames, myUid, { ignoreAtAll: true }), true);

    // Direct by userId in atIds
    const uidMeta = JSON.stringify({ richText: { atIds: [myUid] } });
    const byUid = detectAtMention("@某昵称 帮看下", uidMeta, myNames, myUid);
    assert.equal(byUid.atMeDirect, true);

    // Explicit at_me=true flag with @所有人
    const atMeFlagAtAll = detectAtMention("@所有人 全体通知", JSON.stringify({ at_me: true }), myNames, myUid);
    assert.equal(atMeFlagAtAll.atAll, true);
    assert.equal(atMeFlagAtAll.atMeDirect, false);

    // Plain-text @所有人 without mention metadata
    const plainAtAll = detectAtMention("[富文本] @所有人 分享交流", NO_AT_META_JSON, myNames, myUid);
    assert.equal(plainAtAll.atAll, true);
    assert.equal(plainAtAll.hasMentionMeta, false);
    assert.equal(detectAtMe("[富文本] @所有人 分享交流", NO_AT_META_JSON, myNames, myUid, { ignoreAtAll: false }), false);
  });

  it("enforces ignoreAtAll in group trigger rules", () => {
    const baseMsg = {
      chatType: "group" as const,
      chatId: "75830001",
      senderId: "10086",
      senderName: "张昊天",
    };

    const defaultSettings = larkInboxSettings.schema.parse({});
    // Pure @所有人 blocked by default (ignoreAtAll=true, triggerGroupAtOnly=true)
    assert.equal(
      matchesMessageTriggerRules(
        defaultSettings,
        { ...baseMsg, content: "@所有人 活动", atMe: true, atMeDirect: false, atAll: true },
        false,
        false,
      ),
      false,
    );

    // Combined @所有人 + @me still triggers
    assert.equal(
      matchesMessageTriggerRules(
        defaultSettings,
        { ...baseMsg, content: "@所有人 @张明 看看", atMe: true, atMeDirect: true, atAll: true },
        false,
        false,
      ),
      true,
    );

    // When ignoreAtAll=false, pure @所有人 triggers
    const allowAtAll = larkInboxSettings.schema.parse({ ignoreAtAll: false });
    assert.equal(
      matchesMessageTriggerRules(
        allowAtAll,
        { ...baseMsg, content: "@所有人 活动", atMe: true, atMeDirect: false, atAll: true },
        false,
        false,
      ),
      true,
    );

    // Even when triggerGroupAtOnly=false, ignoreAtAll=true still blocks @所有人 announcements
    const allGroupNoAtAll = larkInboxSettings.schema.parse({
      triggerGroupAtOnly: false,
      ignoreAtAll: true,
    });
    assert.equal(
      matchesMessageTriggerRules(
        allGroupNoAtAll,
        { ...baseMsg, content: "[富文本] @所有人 通知", atMe: false, atMeDirect: false, atAll: true },
        false,
        false,
      ),
      false,
    );
    assert.equal(
      matchesMessageTriggerRules(
        allGroupNoAtAll,
        { ...baseMsg, content: "普通群聊讨论", atMe: false, atMeDirect: false, atAll: false },
        false,
        false,
      ),
      true,
    );
  });
});

describe("shouldAutoReply scopes and safety boundaries", () => {
  const dmDraft = {
    chatId: "75111222",
    chatType: "p2p" as const,
    suggestedAction: "reply" as const,
    messages: [
      {
        msgId: "m1",
        senderId: "u1",
        senderName: "汪睿麟",
        content: "接口文档地址发我下",
        timestamp: 1700000000,
        atMe: false,
      },
    ],
  };

  const groupDraft = {
    chatId: "75999888",
    chatType: "group" as const,
    suggestedAction: "reply" as const,
    messages: [
      {
        msgId: "m2",
        senderId: "u2",
        senderName: "郭嘉",
        content: "@张明 看看这个线上问题",
        timestamp: 1700000001,
        atMe: true,
      },
    ],
  };

  it("never auto-replies when disabled or when suggestedAction is ignore", () => {
    const disabled = larkInboxSettings.schema.parse({ autoReplyEnabled: false, autoReplyScope: "all" });
    assert.equal(shouldAutoReply(disabled, dmDraft), false);

    const allEnabled = larkInboxSettings.schema.parse({ autoReplyEnabled: true, autoReplyScope: "all" });
    assert.equal(shouldAutoReply(allEnabled, { ...dmDraft, suggestedAction: "ignore" }), false);
    assert.equal(shouldAutoReply(allEnabled, { ...groupDraft, suggestedAction: "ignore" }), false);
  });

  it("enforces allowlist scope strictly", () => {
    const emptyAllowlist = larkInboxSettings.schema.parse({
      autoReplyEnabled: true,
      autoReplyScope: "allowlist",
    });
    assert.equal(shouldAutoReply(emptyAllowlist, dmDraft), false);

    const byChat = larkInboxSettings.schema.parse({
      autoReplyEnabled: true,
      autoReplyScope: "allowlist",
      autoReplyChatIds: "75111222",
    });
    assert.equal(shouldAutoReply(byChat, dmDraft), true);
    assert.equal(shouldAutoReply(byChat, groupDraft), false);

    const bySender = larkInboxSettings.schema.parse({
      autoReplyEnabled: true,
      autoReplyScope: "allowlist",
      autoReplySenderIds: "汪睿麟",
    });
    assert.equal(shouldAutoReply(bySender, dmDraft), true);
    assert.equal(shouldAutoReply(bySender, groupDraft), false);
  });

  it("supports dm_only scope with optional keyword filter", () => {
    const dmOnly = larkInboxSettings.schema.parse({
      autoReplyEnabled: true,
      autoReplyScope: "dm_only",
    });
    assert.equal(shouldAutoReply(dmOnly, dmDraft), true);
    assert.equal(shouldAutoReply(dmOnly, groupDraft), false);

    const dmWithKw = larkInboxSettings.schema.parse({
      autoReplyEnabled: true,
      autoReplyScope: "dm_only",
      autoReplyKeywords: "接口文档, 端口",
    });
    assert.equal(shouldAutoReply(dmWithKw, dmDraft), true);
    assert.equal(
      shouldAutoReply(dmWithKw, {
        ...dmDraft,
        messages: [{ ...dmDraft.messages[0], content: "中午吃啥" }],
      }),
      false,
    );
  });

  it("supports all scope with optional keyword filter", () => {
    const allScope = larkInboxSettings.schema.parse({
      autoReplyEnabled: true,
      autoReplyScope: "all",
    });
    assert.equal(shouldAutoReply(allScope, dmDraft), true);
    assert.equal(shouldAutoReply(allScope, groupDraft), true);

    const allWithKw = larkInboxSettings.schema.parse({
      autoReplyEnabled: true,
      autoReplyScope: "all",
      autoReplyKeywords: "线上问题",
    });
    assert.equal(shouldAutoReply(allWithKw, dmDraft), false);
    assert.equal(shouldAutoReply(allWithKw, groupDraft), true);
  });
});
