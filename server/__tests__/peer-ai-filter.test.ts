import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AI_REPLY_WATERMARK,
  DEFAULT_PEER_AI_SIGNATURE_KEYWORDS,
  larkInboxSettings,
} from "../../shared/contracts";
import { detectPeerAiAssistantMessage } from "../bridge";
import { appendAiReplyWatermark } from "../lark-cli";

describe("peer AI assistant loop prevention (watermark + signature filter)", () => {
  it("enables ignorePeerAiReplies with sensible default signature keywords", () => {
    const parsed = larkInboxSettings.schema.parse({});
    assert.equal(parsed.ignorePeerAiReplies, true);
    assert.equal(parsed.peerAiSignatureKeywords, DEFAULT_PEER_AI_SIGNATURE_KEYWORDS);
  });

  it("appends zero-width watermark idempotently and survives trim()", () => {
    const marked = appendAiReplyWatermark("好的我看看");
    assert.ok(marked.endsWith(AI_REPLY_WATERMARK));
    assert.equal(marked.trim(), marked);
    // Idempotent: does not double-append
    assert.equal(appendAiReplyWatermark(marked), marked);
  });

  it("detects invisible zero-width watermark even without any visible signature or keywords", () => {
    const endMarked = detectPeerAiAssistantMessage(appendAiReplyWatermark("没问题"), "");
    assert.equal(endMarked.matched, true);
    assert.equal(endMarked.reason, "watermark");

    const startMarked = detectPeerAiAssistantMessage(`${AI_REPLY_WATERMARK}没问题`, "");
    assert.equal(startMarked.matched, true);
    assert.equal(startMarked.reason, "watermark");
  });

  it("detects common and custom peer AI signatures in header/footer/tail positions", () => {
    const kws = DEFAULT_PEER_AI_SIGNATURE_KEYWORDS;

    assert.equal(
      detectPeerAiAssistantMessage("好的没问题\n\n———   来自 Ai 分身", kws).matched,
      true,
    );
    assert.equal(
      detectPeerAiAssistantMessage("收到，我去确认下\n— 由 姚路行 助手自动回复", kws).matched,
      true,
    );
    assert.equal(
      detectPeerAiAssistantMessage("收到\n由 姚路行 助手自动回复", kws).matched,
      true,
    );
    assert.equal(
      detectPeerAiAssistantMessage("好的 — 由 AI 助手自动回复", kws).matched,
      true,
    );
    assert.equal(
      detectPeerAiAssistantMessage("[AI自动回复] 我现在在开会", kws).matched,
      true,
    );
    assert.equal(
      detectPeerAiAssistantMessage("我现在在开会（AI分身）", kws).matched,
      true,
    );

    // Custom keyword configured by user
    assert.equal(
      detectPeerAiAssistantMessage("好的\n— 某某小秘书", "某某小秘书").matched,
      true,
    );
  });

  it("does not false-positive on normal human messages talking about AI assistants", () => {
    const kws = DEFAULT_PEER_AI_SIGNATURE_KEYWORDS;

    assert.equal(
      detectPeerAiAssistantMessage("咱们这个 AI 自动回复怎么配呀？", kws).matched,
      false,
    );
    assert.equal(
      detectPeerAiAssistantMessage("刚不好意思我这AI分身抽风了哈哈", kws).matched,
      false,
    );
    assert.equal(
      detectPeerAiAssistantMessage("刚才试了下\n我的 AI 分身为什么没触发？", kws).matched,
      false,
    );
    assert.equal(
      detectPeerAiAssistantMessage("这个需求由 AI 审核还是人工审核？", kws).matched,
      false,
    );
  });
});
