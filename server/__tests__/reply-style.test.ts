import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { larkInboxSettings } from "../../shared/contracts";
import { buildHandoffPrompt } from "../bridge";
import { isSafeStyleSample, type RawLarkMessage } from "../sqlite-reader";
import { buildAssistantSystemPrompt, buildReplyStyleGuidance } from "../tools";

describe("humanized reply style & owner style sample safety", () => {
  it("defaults replyTone to casual and learnOwnerStyle to true", () => {
    const defaults = larkInboxSettings.schema.parse({});
    assert.equal(defaults.replyTone, "casual");
    assert.equal(defaults.learnOwnerStyle, true);
    assert.equal(defaults.replyStylePrompt, "");
  });

  it("filters out sensitive or non-conversational messages from style samples", () => {
    // Keep natural Chinese chat lines
    assert.equal(isSafeStyleSample("没事儿了 我找longjun问了"), true);
    assert.equal(isSafeStyleSample("你写的啥理由啊 为啥我的不给退"), true);
    assert.equal(isSafeStyleSample("你技术方案开始搞了吗"), true);
    assert.equal(isSafeStyleSample("我去你位置上问你下"), true);
    assert.equal(isSafeStyleSample("可以找睿麟"), true);

    // Reject URLs, emails, passwords/tokens, bots, tags, long digits, pure ASCII
    assert.equal(isSafeStyleSample("https://example.feishu.cn/wiki/abc"), false);
    assert.equal(isSafeStyleSample("john.smith@gmail.com"), false);
    assert.equal(isSafeStyleSample("pinjys-3Gecxa-gajmex"), false);
    assert.equal(isSafeStyleSample("@Case回归机器人 回归 ppe_regression_9pngs4"), false);
    assert.equal(isSafeStyleSample("[富文本] 你填下吧"), false);
    assert.equal(isSafeStyleSample("验证码是 123456 帮看下"), false);
    assert.equal(isSafeStyleSample("token sk_test_abc12345 给你"), false);
    assert.equal(isSafeStyleSample("ok"), false);
  });

  it("injects tone preset and custom style prompt into system and handoff prompts", () => {
    const settings = larkInboxSettings.schema.parse({
      replyTone: "concise",
      replyStylePrompt: "常用好嘞和行，句尾不打句号",
    });

    const guidance = buildReplyStyleGuidance(settings);
    assert.ok(guidance.includes("极简干练风"));
    assert.ok(guidance.includes("常用好嘞和行，句尾不打句号"));

    const sysPrompt = buildAssistantSystemPrompt(settings);
    assert.ok(sysPrompt.includes("真人化飞书口语规范"));
    assert.ok(sysPrompt.includes("常用好嘞和行，句尾不打句号"));

    const sampleMsg: RawLarkMessage = {
      id: 1,
      msgId: "m1",
      chatId: "75001",
      chatName: "王伟",
      chatTypeNum: 1,
      chatType: "p2p",
      scope: "chat",
      anchor: "",
      rootId: "",
      parentId: "",
      senderId: "u1",
      senderName: "王伟",
      msgType: 4,
      msgTypeName: "TEXT",
      content: "后端代码我推上去了",
      contentData: "{}",
      position: 1,
      createTime: 1700000000,
      direction: "in",
      atMe: false,
      atMeDirect: false,
      atAll: false,
      mentionsOthers: false,
    };

    const handoff = buildHandoffPrompt([sampleMsg], "direct", null, settings, {
      sameChat: ["我去你位置上问你下"],
      recent: ["没事儿了 我找longjun问了"],
    });
    assert.ok(handoff.includes("<owner_style_samples"));
    assert.ok(handoff.includes('scope="this_chat">我去你位置上问你下'));
    assert.ok(handoff.includes('scope="recent">没事儿了 我找longjun问了'));
    assert.ok(handoff.includes("常用好嘞和行，句尾不打句号"));
    assert.ok(handoff.includes("去人机味"));
  });
});
