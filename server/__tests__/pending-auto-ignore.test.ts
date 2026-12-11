import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { larkInboxSettings } from "../../shared/contracts";
import { DraftStore, formatPendingAutoIgnoreReason } from "../store";

const tempDirs: string[] = [];

function makeTempStatePath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "lark-auto-ignore-"));
  tempDirs.push(dir);
  return path.join(dir, "drafts.json");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("pendingAutoIgnoreMinutes setting", () => {
  it("defaults to 120 minutes (2 hours) and allows 0 to disable", () => {
    const defaults = larkInboxSettings.schema.parse({});
    assert.equal(defaults.pendingAutoIgnoreMinutes, 120);

    const disabled = larkInboxSettings.schema.parse({ pendingAutoIgnoreMinutes: 0 });
    assert.equal(disabled.pendingAutoIgnoreMinutes, 0);

    assert.throws(() => larkInboxSettings.schema.parse({ pendingAutoIgnoreMinutes: -1 }));
  });

  it("formats auto-ignore reason cleanly for hours and minutes", () => {
    assert.equal(formatPendingAutoIgnoreReason(2 * 60 * 60 * 1000), "超过 2 小时未处理，已自动忽略");
    assert.equal(formatPendingAutoIgnoreReason(30 * 60 * 1000), "超过 30 分钟未处理，已自动忽略");
  });
});

describe("DraftStore.expireStalePending", () => {
  it("auto-ignores pending drafts older than 2 hours while keeping fresh and non-pending drafts", () => {
    const statePath = makeTempStatePath();
    const store = new DraftStore(statePath);
    const twoHoursMs = 2 * 60 * 60 * 1000;

    const { draft: stalePending } = store.upsertPending({
      chatId: "chat-stale",
      chatName: "超时会话",
      chatType: "p2p",
      anchor: "",
      latestMsgId: "m1",
      replyMode: "direct",
      messages: [
        {
          msgId: "m1",
          senderId: "u1",
          senderName: "张三",
          content: "在吗",
          timestamp: 1000,
          atMe: false,
        },
      ],
      draftText: "在的，怎么了？",
      reasoning: "常规问候",
      suggestedAction: "reply",
      agentId: "agent-1",
    });

    const { draft: freshPending } = store.upsertPending({
      chatId: "chat-fresh",
      chatName: "近期会话",
      chatType: "group",
      anchor: "a1",
      latestMsgId: "m2",
      replyMode: "quote",
      messages: [
        {
          msgId: "m2",
          senderId: "u2",
          senderName: "李四",
          content: "看一下这个",
          timestamp: 2000,
          atMe: true,
        },
      ],
      draftText: "我看下",
      reasoning: "群里 @我",
      suggestedAction: "reply",
      agentId: "agent-2",
    });

    const processingDraft = store.upsertProcessing({
      chatId: "chat-processing",
      chatName: "排查中会话",
      chatType: "p2p",
      anchor: "",
      latestMsgId: "m3",
      replyMode: "direct",
      messages: [
        {
          msgId: "m3",
          senderId: "u3",
          senderName: "王五",
          content: "帮查个日志",
          timestamp: 1000,
          atMe: false,
        },
      ],
    });

    const { draft: sentDraft } = store.upsertPending({
      chatId: "chat-sent",
      chatName: "已发送会话",
      chatType: "p2p",
      anchor: "",
      latestMsgId: "m4",
      replyMode: "direct",
      messages: [],
      draftText: "好的",
      reasoning: "",
      suggestedAction: "reply",
      agentId: "agent-4",
    });
    store.markSent(sentDraft.id, { sentResult: "ok" });

    // Make stalePending and processingDraft older than 2 hours, keep freshPending within 1 hour
    const now = Date.now();
    stalePending.updatedAt = now - twoHoursMs - 1000;
    freshPending.updatedAt = now - 60 * 60 * 1000;
    processingDraft.updatedAt = now - twoHoursMs - 5000;

    let notified = 0;
    const unsub = store.subscribe(() => {
      notified += 1;
    });

    const expiredCount = store.expireStalePending(twoHoursMs, now);
    unsub();

    assert.equal(expiredCount, 1);
    assert.equal(notified, 1);
    assert.equal(store.pendingCount(), 1);

    const reloaded = new DraftStore(statePath);
    const reloadedStale = reloaded.getById(stalePending.id);
    assert.equal(reloadedStale?.status, "ignored");
    assert.equal(reloadedStale?.sentResult, "超过 2 小时未处理，已自动忽略");
    assert.equal(reloadedStale?.resolvedAt, now);

    assert.equal(reloaded.getById(freshPending.id)?.status, "pending");
    assert.equal(reloaded.getById(processingDraft.id)?.status, "processing");
    assert.equal(reloaded.getById(sentDraft.id)?.status, "sent");
  });

  it("does nothing when maxAgeMs is 0 or negative", () => {
    const statePath = makeTempStatePath();
    const store = new DraftStore(statePath);

    const { draft } = store.upsertPending({
      chatId: "chat-1",
      chatName: "测试",
      chatType: "p2p",
      anchor: "",
      latestMsgId: "m1",
      replyMode: "direct",
      messages: [],
      draftText: "收到",
      reasoning: "",
      suggestedAction: "reply",
      agentId: "agent-1",
    });
    const now = draft.updatedAt + 10 * 60 * 60 * 1000;

    assert.equal(store.expireStalePending(0, now), 0);
    assert.equal(store.expireStalePending(-1000, now), 0);
    assert.equal(store.getById(draft.id)?.status, "pending");
  });
});
