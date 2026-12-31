import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, it } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { larkInboxSettings } from "../../shared/contracts";
import type { LarkMessageBridge } from "../bridge";
import { OutboundInquiryStore } from "../inquiries";
import {
  forwardLarkMessages,
  normalizeAttachmentPath,
  parseSentMsgIds,
  sendLarkReply,
} from "../lark-cli";
import { resolvePaths } from "../paths";
import { DraftStore } from "../store";
import { createLarkAgentTools, GENERAL_AGENT_LARK_HINT } from "../tools";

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

function createFakeLarkPython(dir: string) {
  const logPath = path.join(dir, "cli-calls.jsonl");
  const fakePythonBin = path.join(dir, "fake-python.mjs");
  writeFileSync(
    fakePythonBin,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const stdin = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, stdin }) + "\\n");
if (args[2] === "send") {
  let seq = 1;
  const lines = [];
  if (args.includes("-")) {
    lines.push("已发送 msg_id=om_send_" + (seq++));
  }
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--image" || args[i] === "--file") {
      lines.push("已发送 msg_id=om_send_" + (seq++));
    }
  }
  process.stdout.write(lines.join("\\n"));
  process.exit(0);
}
if (args[2] === "forward") {
  const merge = args.includes("--merge");
  const toIdx = args.indexOf("--to");
  const msgIds = args.slice(3, toIdx);
  if (merge) {
    process.stdout.write("已转发 msg_id=om_fwd_merged_1");
  } else {
    process.stdout.write(msgIds.map((_, idx) => "已转发 msg_id=om_fwd_" + (idx + 1)).join("\\n"));
  }
  process.exit(0);
}
process.stderr.write("unsupported command");
process.exit(1);
`,
    "utf8",
  );
  chmodSync(fakePythonBin, 0o755);

  const paths = {
    ...resolvePaths(larkInboxSettings.schema.parse({ larkxHome: dir, larkxDir: dir })),
    pythonBin: fakePythonBin,
  };

  const readCalls = () =>
    readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { args: string[]; stdin: string });

  return { paths, readCalls };
}

describe("LarkAgentX multi-type send & forward CLI wrappers", () => {
  it("supports plain text, markdown, images, files, combined payloads, file:// URIs, and validation", async () => {
    const dir = makeTempDir("lark-send-types-");
    const { paths, readCalls } = createFakeLarkPython(dir);

    const img1 = path.join(dir, "shot1.png");
    const img2 = path.join(dir, "shot2.png");
    const docFile = path.join(dir, "report.pdf");
    const emptyFile = path.join(dir, "empty.txt");
    writeFileSync(img1, Buffer.from("fake-png-1"));
    writeFileSync(img2, Buffer.from("fake-png-2"));
    writeFileSync(docFile, Buffer.from("fake-pdf-content"));
    writeFileSync(emptyFile, Buffer.alloc(0));

    assert.equal(parseSentMsgIds("已发送 msg_id=a1\n已发送 msg_id=a2\n已发送 msg_id=a1").join(","), "a1,a2");
    assert.equal(normalizeAttachmentPath(pathToFileURL(img1).href), img1);

    // 1. Plain text (markdown: false) omits -m
    const plainRes = await sendLarkReply(paths, "feishu", {
      chatId: "7001",
      text: "纯文本消息",
      markdown: false,
      replyMode: "direct",
    });
    assert.equal(plainRes.ok, true);
    assert.equal(plainRes.msgId, "om_send_1");
    assert.deepEqual(plainRes.msgIds, ["om_send_1"]);

    // 2. Image-only send (no text, file:// + relative path via cwd) omits -m and -
    const imgOnlyRes = await sendLarkReply(paths, "feishu", {
      chatId: "7001",
      text: "",
      images: [pathToFileURL(img1).href, "shot2.png"],
      cwd: dir,
      replyMode: "quote",
      quoteMsgId: "m_origin_1",
    });
    assert.equal(imgOnlyRes.ok, true);
    assert.equal(imgOnlyRes.msgId, "om_send_1");
    assert.deepEqual(imgOnlyRes.msgIds, ["om_send_1", "om_send_2"]);

    // 3. Combined markdown + image + file
    const comboRes = await sendLarkReply(paths, "feishu", {
      chatId: "7001",
      text: "**实测通过**，截图和报告附上",
      markdown: true,
      images: [img1],
      files: [docFile],
      replyMode: "thread",
      anchor: "m_root_9",
    });
    assert.equal(comboRes.ok, true);
    assert.deepEqual(comboRes.msgIds, ["om_send_1", "om_send_2", "om_send_3"]);

    // 4. Validation errors reject before spawning CLI
    const missingRes = await sendLarkReply(paths, "feishu", {
      chatId: "7001",
      text: "",
      images: [path.join(dir, "nope.png")],
      replyMode: "direct",
    });
    assert.equal(missingRes.ok, false);
    assert.match(missingRes.output, /图片文件不存在/);

    const emptyRes = await sendLarkReply(paths, "feishu", {
      chatId: "7001",
      text: "",
      files: [emptyFile],
      replyMode: "direct",
    });
    assert.equal(emptyRes.ok, false);
    assert.match(emptyRes.output, /文件为空无法发送/);

    const calls = readCalls();
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].args, ["-m", "larkx.cli", "send", "7001", "-"]);
    assert.equal(calls[0].stdin, "纯文本消息");

    assert.deepEqual(calls[1].args, [
      "-m",
      "larkx.cli",
      "send",
      "7001",
      "--quote",
      "m_origin_1",
      "--image",
      img1,
      "--image",
      img2,
    ]);
    assert.equal(calls[1].stdin, "");

    assert.deepEqual(calls[2].args, [
      "-m",
      "larkx.cli",
      "send",
      "7001",
      "-m",
      "-",
      "--root",
      "m_root_9",
      "--image",
      img1,
      "--file",
      docFile,
    ]);
    assert.equal(calls[2].stdin, "**实测通过**，截图和报告附上");
  });

  it("forwards messages individually or merged via forwardLarkMessages", async () => {
    const dir = makeTempDir("lark-forward-");
    const { paths, readCalls } = createFakeLarkPython(dir);

    const res1 = await forwardLarkMessages(paths, "feishu", {
      chatId: "7002",
      msgIds: ["m1", "m2"],
      merge: false,
    });
    assert.equal(res1.ok, true);
    assert.deepEqual(res1.msgIds, ["om_fwd_1", "om_fwd_2"]);

    const res2 = await forwardLarkMessages(paths, "feishu", {
      chatId: "7002",
      msgIds: ["m1", "m2"],
      merge: true,
    });
    assert.equal(res2.ok, true);
    assert.deepEqual(res2.msgIds, ["om_fwd_merged_1"]);

    const calls = readCalls();
    assert.deepEqual(calls[0].args, ["-m", "larkx.cli", "forward", "m1", "m2", "--to", "7002"]);
    assert.deepEqual(calls[1].args, [
      "-m",
      "larkx.cli",
      "forward",
      "m1",
      "m2",
      "--to",
      "7002",
      "--merge",
    ]);
  });
});

describe("lark_ask_chat & lark_upsert_draft multi-type payloads", () => {
  it("supports image-only, file, markdown/plain, forward, and multi-msgId inquiry routing in lark_ask_chat", async () => {
    const dir = makeTempDir("lark-ask-media-");
    const settings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      outboundSendSignature: "— AI代发",
    });
    const paths = resolvePaths(settings);
    const store = new DraftStore(paths.statePath);
    const inquiryStore = new OutboundInquiryStore(paths.inquiriesPath);
    const mockServer = { notifications: { async send() {} } } as unknown as PluginServerContext;
    const mockBridge = { getRecentBatch: () => null } as unknown as LarkMessageBridge;

    const sendCalls: Array<Parameters<typeof sendLarkReply>[2]> = [];
    const forwardCalls: Array<Parameters<typeof forwardLarkMessages>[2]> = [];

    const tools = createLarkAgentTools({
      server: mockServer,
      getSettings: () => settings,
      store,
      bridge: mockBridge,
      inquiryStore,
      sendReply: async (_p, _r, input) => {
        sendCalls.push(input);
        const ids: string[] = [];
        if (input.text.trim()) ids.push(`om_txt_${sendCalls.length}`);
        for (let i = 0; i < (input.images?.length ?? 0); i += 1) {
          ids.push(`om_img_${sendCalls.length}_${i + 1}`);
        }
        for (let i = 0; i < (input.files?.length ?? 0); i += 1) {
          ids.push(`om_file_${sendCalls.length}_${i + 1}`);
        }
        return {
          ok: true,
          msgId: ids[0] ?? "",
          msgIds: ids,
          output: ids.map((id) => `已发送 msg_id=${id}`).join("\n"),
        };
      },
      forwardMessages: async (_p, _r, input) => {
        forwardCalls.push(input);
        return {
          ok: true,
          msgId: "om_fwd_99",
          msgIds: ["om_fwd_99"],
          output: "已转发 msg_id=om_fwd_99",
        };
      },
    });

    const askChat = tools.find((t) => t.name === "lark_ask_chat")!;
    const execCtx = {
      agent: { id: "agent-media", cwd: dir, workspaceId: null },
    } as unknown as Parameters<typeof askChat.execute>[1];

    // Hint mentions images/files/markdown/forward
    assert.ok(GENERAL_AGENT_LARK_HINT.includes("images"));
    assert.ok(GENERAL_AGENT_LARK_HINT.includes("files"));
    assert.ok(GENERAL_AGENT_LARK_HINT.includes("forwardMsgIds"));

    // 1. Empty payload rejected
    const emptyRes = await askChat.execute(
      { chatId: "8001", anchor: "", replyMode: "direct", trackReply: true, reason: "" },
      execCtx,
    );
    assert.equal((emptyRes.structuredContent as { status: string }).status, "failed");
    assert.equal(sendCalls.length, 0);

    // 2. Image-only send: no text, no signature, no watermark
    const imgOnlyRes = await askChat.execute(
      {
        chatId: "8001",
        chatName: "测试群",
        chatType: "group",
        images: ["spotcheck.png"],
        anchor: "",
        replyMode: "direct",
        trackReply: false,
        reason: "补发实测截图",
      },
      execCtx,
    );
    const imgOnlyData = imgOnlyRes.structuredContent as {
      status: string;
      msgId: string;
      msgIds: string[];
      sentTypes: string[];
    };
    assert.equal(imgOnlyData.status, "sent");
    assert.equal(imgOnlyData.msgId, "om_img_1_1");
    assert.deepEqual(imgOnlyData.sentTypes, ["image"]);
    assert.equal(sendCalls[0].text, "");
    assert.equal(sendCalls[0].aiWatermark, false);
    assert.deepEqual(sendCalls[0].images, [path.join(dir, "spotcheck.png")]);

    // 3. Combined plain text + image + file tracks ALL sent msgIds for quote/reaction routing
    const comboRes = await askChat.execute(
      {
        chatId: "8002",
        chatName: "项目群",
        chatType: "group",
        text: "实测通过，如图",
        markdown: false,
        images: ["shot.png"],
        files: ["log.txt"],
        anchor: "",
        replyMode: "direct",
        trackReply: true,
        reason: "同步实测结果",
      },
      execCtx,
    );
    const comboData = comboRes.structuredContent as {
      status: string;
      msgId: string;
      msgIds: string[];
      sentTypes: string[];
    };
    assert.equal(comboData.status, "sent");
    assert.deepEqual(comboData.msgIds, ["om_txt_2", "om_img_2_1", "om_file_2_1"]);
    assert.deepEqual(comboData.sentTypes, ["text", "image", "file"]);
    assert.equal(sendCalls[1].markdown, false);
    assert.ok(sendCalls[1].text.includes("— AI代发"));

    // Quoting the IMAGE message (second msgId) still routes back to agent-media!
    const matchedQuoteImg = inquiryStore.matchIncoming({
      chatId: "8002",
      chatType: "group",
      anchor: "",
      rootId: "",
      parentId: "om_img_2_1",
      createTime: Math.floor(Date.now() / 1000) + 10,
      atMeDirect: false,
      atAll: false,
      mentionsOthers: false,
      content: "这张图里数据对了",
    });
    assert.equal(matchedQuoteImg?.originAgentId, "agent-media");

    // Reacting to the FILE message (third msgId) also routes back!
    const matchedReactFile = inquiryStore.matchReaction({
      msgId: "om_file_2_1",
      senderId: "u_peer",
      senderName: "同事A",
    });
    assert.equal(matchedReactFile?.originAgentId, "agent-media");

    // 4. Forward (merge) + accompanying note
    const fwdRes = await askChat.execute(
      {
        chatId: "8003",
        text: "把刚才排查记录转你参考",
        forwardMsgIds: ["m_orig_1", "m_orig_2"],
        forwardMerge: true,
        anchor: "",
        replyMode: "direct",
        trackReply: false,
        reason: "",
      },
      execCtx,
    );
    const fwdData = fwdRes.structuredContent as {
      status: string;
      msgIds: string[];
      sentTypes: string[];
    };
    assert.equal(fwdData.status, "sent");
    assert.deepEqual(forwardCalls, [{ chatId: "8003", msgIds: ["m_orig_1", "m_orig_2"], merge: true }]);
    assert.deepEqual(fwdData.msgIds, ["om_fwd_99", "om_txt_3"]);
    assert.deepEqual(fwdData.sentTypes, ["forward_merge", "markdown"]);
  });

  it("supports attachments in lark_upsert_draft for both auto-reply and pending drafts", async () => {
    const dir = makeTempDir("lark-draft-media-");
    const autoSettings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      dmMode: "all_auto",
      groupMode: "all_auto",
      autoReplyEnabled: true,
      autoReplyMode: "smart",
      autoReplyMinConfidence: "high",
      autoReplySignature: "— AI代答",
    });
    const paths = resolvePaths(autoSettings);
    const store = new DraftStore(paths.statePath);
    const mockServer = { notifications: { async send() {} } } as unknown as PluginServerContext;
    const mockBridge = { getRecentBatch: () => null } as unknown as LarkMessageBridge;

    const sendCalls: Array<Parameters<typeof sendLarkReply>[2]> = [];
    const tools = createLarkAgentTools({
      server: mockServer,
      getSettings: () => autoSettings,
      store,
      bridge: mockBridge,
      sendReply: async (_p, _r, input) => {
        sendCalls.push(input);
        return {
          ok: true,
          msgId: "om_auto_img_1",
          msgIds: ["om_auto_img_1"],
          output: "已发送 msg_id=om_auto_img_1",
        };
      },
    });
    const upsert = tools.find((t) => t.name === "lark_upsert_draft")!;
    const execCtx = {
      agent: { id: "agent-draft-media", cwd: dir },
    } as unknown as Parameters<typeof upsert.execute>[1];

    // Image-only auto-reply: sends without attaching stray signature
    const res1 = await upsert.execute(
      {
        chatId: "9001",
        chatName: "私聊",
        chatType: "p2p",
        anchor: "",
        draftText: "",
        images: ["preview.png"],
        reasoning: "对方要实测截图",
        suggestedAction: "reply",
        decision: "auto_answer",
        confidence: "high",
      },
      execCtx,
    );
    const d1 = res1.structuredContent as { status: string; draftId: string };
    assert.equal(d1.status, "auto_sent");
    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0].text, "");
    assert.equal(sendCalls[0].aiWatermark, false);
    assert.deepEqual(sendCalls[0].images, [path.join(dir, "preview.png")]);

    // Pending draft (need_human) preserves images/files/markdown on DraftStore
    const res2 = await upsert.execute(
      {
        chatId: "9002",
        chatName: "审批群",
        chatType: "group",
        anchor: "",
        draftText: "报告放附件了",
        markdown: false,
        files: ["audit.xlsx"],
        reasoning: "需人工确认是否外发",
        suggestedAction: "reply",
        decision: "need_human",
        confidence: "high",
      },
      execCtx,
    );
    const d2 = res2.structuredContent as { status: string; draftId: string };
    assert.equal(d2.status, "pending");
    const saved = store.getById(d2.draftId);
    assert.equal(saved?.markdown, false);
    assert.deepEqual(saved?.files, [path.join(dir, "audit.xlsx")]);
  });
});
