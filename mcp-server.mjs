#!/usr/bin/env node
/**
 * Lightweight zero-dependency stdio MCP server exposing paseo-lark-inbox's
 * read / search / image-download / send tools over its live Unix-socket IPC.
 *
 * Designed for Terminal Claude Code (and any standard MCP client) without
 * background reply-tracking or callback monitoring.
 */
import http from "node:http";
import os from "node:os";
import path from "node:path";

const SERVER_INFO = {
  name: "paseo-lark",
  version: "0.1.0",
};

const INSTRUCTIONS = [
  "飞书查群、读消息、看图与以本人身份发消息工具（通过 paseo-lark-inbox 本地 IPC 接入，不含后台回流监控）：",
  "- 凡是主人让你以本人身份给飞书联系人或群聊发消息、发图片/截图、发文件、转发消息、去群里问问题、查聊天记录或看群内截图时，统一使用本 MCP 提供的 `lark_bound_chats`、`lark_search_chats`、`lark_read_messages`、`lark_download_message_image`、`lark_ask_chat`，严禁改用 `lark-im`（`lark-cli im`）或终端直接执行 `lark send`。",
  "- 当主人说「发到群里」「看下群里消息」等未点名具体群名时，先调 `lark_bound_chats` 查看当前工作目录已绑定的飞书会话。",
  "- `lark_ask_chat` 支持发送纯文本（`markdown: false`）、Markdown 富文本（默认 `markdown: true`）、本地图片/截图（`images`）、本地文件（`files`）以及消息转发（`forwardMsgIds` / `forwardMerge`），可单独发图/发文件/转发，也可搭配正文一次发出；以主人本人身份免确认直发（正文自动附带配置的末尾署名，不开启后台回流追踪）并返回 `msg_id`。",
  "- 发完消息后如果需要查看对方后续回复，调用 `lark_read_messages(chatId, afterMsgId=msg_id)` 拉取该消息之后的新消息即可。",
  "- 聊天记录中出现 `[图片]` 或截图时，先从 `lark_read_messages` 拿到对应 `msg_id`，再调 `lark_download_message_image` 下载到本地后直接读图查看。",
  "- 群聊需要 @ 某人时可直接写「@姓名」或在 `mentions` 中传 `{ name }`；文案保持真人飞书口语，简短自然，不要客服腔。",
].join("\n");

const TOOLS = [
  {
    name: "lark_bound_chats",
    description:
      "查询当前工作目录在 paseo-lark-inbox 中已绑定的飞书群聊/会话。当用户说「发到群里」「看下群里消息」未点名具体群名时优先调用。",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "可选：工作目录路径；省略时默认使用当前进程的工作目录",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "lark_search_chats",
    description:
      "查询可发送/可读取的飞书群聊与私聊会话，获取纯数字 chatId。默认按白名单过滤群聊，并优先返回当前工作区绑定的会话。",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "群名、联系人姓名或 chatId 关键词，留空列出白名单/近期会话",
        },
        online: {
          type: "boolean",
          description: "本地未搜到私聊联系人时可设为 true 联网搜飞书通讯录并解析私聊 chatId",
        },
        includeNonWhitelisted: {
          type: "boolean",
          description: "默认 false（群聊仅限白名单）；仅当主人明确指定非白名单联系人/群时设为 true",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "lark_read_messages",
    description:
      "只读查询指定飞书会话（或话题）的最近本地消息记录（含被引用原消息的 msg_id 与原文预览）；传入 afterMsgId 可只拉取某条消息之后的后续回复。",
    inputSchema: {
      type: "object",
      properties: {
        chatId: {
          type: "string",
          description: "飞书会话纯数字 chat_id",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "拉取条数，默认 20",
        },
        anchor: {
          type: "string",
          description: "可选：话题根消息 ID（仅看某话题内消息时传入）",
        },
        afterMsgId: {
          type: "string",
          description: "可选：只返回该 msg_id 之后的新消息（适合发完消息后查看对方后续回复）",
        },
      },
      required: ["chatId"],
      additionalProperties: false,
    },
  },
  {
    name: "lark_download_message_image",
    description:
      "只读下载指定飞书消息中的图片/截图（支持纯图片与富文本内嵌图，自动解密落盘），返回本地文件路径供读图查看。",
    inputSchema: {
      type: "object",
      properties: {
        msgId: {
          type: "string",
          description: "包含图片的消息 msg_id（从 lark_read_messages 获取）",
        },
        chatId: {
          type: "string",
          description: "可选：该消息所属飞书会话纯数字 chat_id，传入可加速定位",
        },
      },
      required: ["msgId"],
      additionalProperties: false,
    },
  },
  {
    name: "lark_ask_chat",
    description:
      "以主人本人身份向指定飞书群聊或联系人发消息/提问，支持纯文本、Markdown 富文本、本地图片/截图、本地文件及消息转发（可单独发附件/转发，也可搭配正文一起发送；正文自动附带配置的末尾署名，不做后台回流监听）。返回 sent msg_id，后续可用 lark_read_messages(chatId, afterMsgId) 查看对方回复。",
    inputSchema: {
      type: "object",
      properties: {
        chatId: {
          type: "string",
          description: "目标飞书会话纯数字 chat_id（先调 lark_bound_chats 或 lark_search_chats 获取）",
        },
        text: {
          type: "string",
          description:
            "可选：要发送的消息正文（以主人第一人称真人飞书口语表达，简短自然、不要客服腔）；仅发图片/文件/转发时可省略",
        },
        markdown: {
          type: "boolean",
          description:
            "可选：正文是否按 Markdown 富文本（代码块、列表、引用、标题、加粗、斜体、链接）发送，默认 true；传 false 按纯文本发送",
        },
        images: {
          type: "array",
          description: "可选：要发送的本地图片路径数组（支持多张、支持 ~ 与 file:// 路径）",
          items: { type: "string" },
        },
        files: {
          type: "array",
          description: "可选：要发送的本地文件路径数组（支持多个、单文件上限 100MB、支持 ~ 与 file:// 路径）",
          items: { type: "string" },
        },
        forwardMsgIds: {
          type: "array",
          description: "可选：要转发到目标会话的原消息 msg_id 数组（默认逐条转发；配合 forwardMerge=true 合并转发）",
          items: { type: "string" },
        },
        forwardMerge: {
          type: "boolean",
          description: "可选：转发多条消息时是否合并为一条聊天记录转发（消息需来自同一会话），默认 false",
        },
        chatName: {
          type: "string",
          description: "可选：目标会话名称（若本地库无记录时用于展示）",
        },
        chatType: {
          type: "string",
          enum: ["p2p", "group", "topic_group", "unknown"],
          description: "可选：会话类型",
        },
        mentions: {
          type: "array",
          description: "群聊需要 @ 特定人时传入 [{ name, userId? }]；也可直接在正文写「@姓名」自动解析",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              userId: { type: "string" },
            },
            required: ["name"],
            additionalProperties: false,
          },
        },
        anchor: {
          type: "string",
          description: "可选：话题群或普通群已有话题的根消息 ID（replyMode=thread 时生效）",
        },
        quoteMsgId: {
          type: "string",
          description: "可选：要引用回复的目标消息 msg_id（replyMode=quote 时传入）",
        },
        replyMode: {
          type: "string",
          enum: ["direct", "quote", "thread"],
          description: "发送方式：direct（直接发）| quote（引用回复）| thread（话题回复）",
        },
        reason: {
          type: "string",
          description: "可选：给主人看的发送目的/背景说明",
        },
      },
      required: ["chatId"],
      additionalProperties: false,
    },
  },
];

const TOOL_TO_ACTION = {
  lark_bound_chats: "bound_chats",
  lark_search_chats: "search_chats",
  lark_read_messages: "read_messages",
  lark_download_message_image: "download_image",
  lark_ask_chat: "ask_chat",
};

function resolveSocketPath() {
  const fromEnv = process.env.PASEO_LARK_IPC_SOCKET?.trim();
  if (fromEnv) return fromEnv;
  const larkxHome = process.env.LARKX_HOME?.trim() || path.join(os.homedir(), ".larkx");
  return path.join(larkxHome, "paseo_lark_inbox.sock");
}

function callIpcAction(payload, timeoutMs = 60_000) {
  const socketPath = resolveSocketPath();
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: "/action",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let chunks = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          chunks += chunk;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(chunks || "{}");
            resolve({ statusCode: res.statusCode ?? 500, data: parsed });
          } catch (err) {
            reject(new Error(`IPC 返回非法 JSON (HTTP ${res.statusCode}): ${chunks.slice(0, 200)}`));
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`调用 Paseo 飞书插件 IPC 超时 (${timeoutMs}ms)`));
    });
    req.on("error", (err) => {
      const code = err && typeof err === "object" && "code" in err ? err.code : "";
      if (code === "ENOENT" || code === "ECONNREFUSED") {
        reject(
          new Error(
            `无法连接到 Paseo 飞书插件 IPC（${socketPath}）。请确认 Paseo daemon 正在运行且 lark-inbox 插件已启用。`,
          ),
        );
        return;
      }
      reject(err);
    });
    req.write(body);
    req.end();
  });
}

function writeJson(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  writeJson({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  writeJson({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }

  if (method === "initialize") {
    const protocolVersion =
      typeof params?.protocolVersion === "string" && params.protocolVersion
        ? params.protocolVersion
        : "2024-11-05";
    sendResult(id, {
      protocolVersion,
      capabilities: {
        tools: {},
      },
      serverInfo: SERVER_INFO,
      instructions: INSTRUCTIONS,
    });
    return;
  }

  if (method === "ping") {
    if (!isNotification) sendResult(id, {});
    return;
  }

  if (method === "tools/list") {
    sendResult(id, { tools: TOOLS });
    return;
  }

  if (method === "tools/call") {
    const toolName = typeof params?.name === "string" ? params.name : "";
    const args =
      params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? params.arguments
        : {};
    const action = TOOL_TO_ACTION[toolName];
    if (!action) {
      sendResult(id, {
        content: [{ type: "text", text: `未知工具: ${toolName}` }],
        isError: true,
      });
      return;
    }

    const callerCwd =
      typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : process.cwd();

    try {
      const hasUploads =
        action === "ask_chat" &&
        ((Array.isArray(args.images) && args.images.length > 0) ||
          (Array.isArray(args.files) && args.files.length > 0));
      const { statusCode, data } = await callIpcAction(
        {
          action,
          ...args,
          cwd: callerCwd,
        },
        hasUploads ? 180_000 : 60_000,
      );

      if (statusCode >= 400 || data?.ok === false) {
        const errText = data?.error || data?.text || `IPC 调用失败 (HTTP ${statusCode})`;
        sendResult(id, {
          content: [{ type: "text", text: String(errText) }],
          isError: true,
        });
        return;
      }

      const text =
        typeof data?.text === "string" && data.text
          ? data.text
          : JSON.stringify(data?.structuredContent ?? data, null, 2);
      const isToolError = data?.structuredContent?.status === "failed";
      sendResult(id, {
        content: [{ type: "text", text }],
        ...(isToolError ? { isError: true } : {}),
      });
    } catch (err) {
      sendResult(id, {
        content: [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ],
        isError: true,
      });
    }
    return;
  }

  if (!isNotification) {
    sendError(id, -32601, `Method not found: ${method}`);
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newlineIdx = buffer.indexOf("\n");
  while (newlineIdx !== -1) {
    const line = buffer.slice(0, newlineIdx).trim();
    buffer = buffer.slice(newlineIdx + 1);
    if (line) {
      try {
        const parsed = JSON.parse(line);
        void handleRequest(parsed).catch((err) => {
          if (parsed && parsed.id !== undefined && parsed.id !== null) {
            sendError(parsed.id, -32603, err instanceof Error ? err.message : String(err));
          }
        });
      } catch {
        sendError(null, -32700, "Parse error");
      }
    }
    newlineIdx = buffer.indexOf("\n");
  }
});

process.stdin.on("end", () => {
  process.exit(0);
});
