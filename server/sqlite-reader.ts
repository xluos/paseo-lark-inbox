import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { ChatType, ReplyMode } from "../shared/contracts";
import { formatStoredMessageContent } from "./card-text";

const CHAT_TYPE_MAP: Record<number, ChatType> = {
  1: "p2p",
  2: "group",
  3: "topic_group",
};

const SYSTEM_SENDER_IDS = new Set(["1"]);

export interface RawLarkMessage {
  id: number;
  msgId: string;
  chatId: string;
  chatName: string;
  chatTypeNum: number;
  chatType: ChatType;
  scope: string;
  anchor: string;
  rootId: string;
  parentId: string;
  senderId: string;
  senderName: string;
  msgType: number;
  msgTypeName: string;
  content: string;
  contentData: string;
  position: number;
  createTime: number;
  direction: string;
  atMe: boolean;
  atMeDirect: boolean;
  atAll: boolean;
  mentionsOthers: boolean;
}

function openReadOnly(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec("PRAGMA query_only = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

/**
 * In Feishu, modern topic groups (chatMode=THREAD / THREAD_V2) still report chat_type=2 (GROUP)
 * rather than legacy chat_type=3 (TOPIC_GROUP). LarkAgentX marks root posts in those groups
 * with scope='topic' and empty root_id (whereas normal group root messages have scope='chat').
 */
function queryTopicGroupChatIdsInDb(db: DatabaseSync, chatIds: Iterable<string>): Set<string> {
  const unique = [...new Set([...chatIds].map((id) => id.trim()).filter(Boolean))];
  const result = new Set<string>();
  if (unique.length === 0) return result;
  try {
    const placeholders = unique.map(() => "?").join(",");
    const rows = db
      .prepare(
        `SELECT DISTINCT chat_id FROM messages
         WHERE chat_id IN (${placeholders})
           AND chat_type = 2
           AND scope = 'topic'
           AND COALESCE(root_id, '') = ''`,
      )
      .all(...unique) as Array<{ chat_id?: string }>;
    for (const r of rows) {
      if (r.chat_id) result.add(String(r.chat_id));
    }
  } catch {
    // Minimal/legacy SQLite schemas may omit scope or root_id columns
  }
  return result;
}

export function isTopicGroupChat(dbPath: string, chatId: string): boolean {
  const trimmed = chatId.trim();
  if (!trimmed || !existsSync(dbPath)) return false;
  const db = openReadOnly(dbPath);
  try {
    const chatRow = db
      .prepare("SELECT chat_type FROM chats WHERE chat_id = ? LIMIT 1")
      .get(trimmed) as { chat_type?: number } | undefined;
    if (Number(chatRow?.chat_type ?? 0) === 3) return true;
    const legacyMsg = db
      .prepare("SELECT 1 FROM messages WHERE chat_id = ? AND chat_type = 3 LIMIT 1")
      .get(trimmed);
    if (legacyMsg) return true;
    return queryTopicGroupChatIdsInDb(db, [trimmed]).has(trimmed);
  } catch {
    return false;
  } finally {
    db.close();
  }
}

/**
 * Normalize the effective thread anchor for a message:
 * - Topic groups and normal group threads carry an explicit `anchor`.
 * - In Feishu P2P chats (chat_type=1), in-thread replies carry `position < 0` and `root_id`
 *   while LarkAgentX leaves `scope='chat'` and `anchor=''`.
 */
export function resolveEffectiveAnchor(
  msg: Pick<RawLarkMessage, "chatType" | "anchor" | "position"> & { rootId?: string },
): string {
  const explicit = (msg.anchor || "").trim();
  if (explicit) return explicit;
  if ((msg.chatType === "p2p" || msg.chatType === "group") && msg.position < 0) {
    return (msg.rootId || "").trim();
  }
  return "";
}

/**
 * In Feishu normal groups (chat_type=2) and P2P chats (chat_type=1), replies sent inside a thread
 * (isReplyInThread=true, threadMessageType=2) do not occupy a main-timeline slot and carry a
 * negative position (-3). Ordinary top-level quoted replies carry a positive position (> 0).
 */
export function isMessageInThread(
  msg: Pick<RawLarkMessage, "chatType" | "anchor" | "position"> & { rootId?: string },
): boolean {
  const effectiveAnchor = resolveEffectiveAnchor(msg);
  if (!effectiveAnchor) return false;
  if (msg.chatType === "topic_group") return true;
  return (msg.chatType === "group" || msg.chatType === "p2p") && msg.position < 0;
}

export function hasExistingGroupThread(
  dbPath: string,
  chatId: string,
  anchor: string,
): boolean {
  const cid = chatId.trim();
  const root = anchor.trim();
  if (!cid || !root || !existsSync(dbPath)) return false;
  const db = openReadOnly(dbPath);
  try {
    const row = db
      .prepare(
        `SELECT 1 FROM messages
         WHERE chat_id = ? AND (anchor = ? OR root_id = ?) AND position < 0
         LIMIT 1`,
      )
      .get(cid, root, root);
    return Boolean(row);
  } catch {
    return false;
  } finally {
    db.close();
  }
}

/**
 * Unified guardrail before calling lark send:
 * - Never allow replyMode="thread" to forcibly create a brand-new Feishu topic on an ordinary
 *   top-level/quoted message in a normal group (chatType === "group").
 * - DO allow replyMode="thread" when replying inside a topic_group (legacy or THREAD_V2) OR
 *   continuing an already-existing thread in a normal group (anchor already has position < 0 replies).
 */
export function resolveEffectiveReplyMode(options: {
  dbPath: string;
  chatId: string;
  chatType: ChatType;
  requestedMode: ReplyMode;
  anchor?: string;
}): ReplyMode {
  if (options.requestedMode !== "thread") {
    return options.requestedMode;
  }
  const anchor = options.anchor?.trim() ?? "";
  if (!anchor) {
    return "quote";
  }
  if (options.chatType === "topic_group") {
    return "thread";
  }
  if (options.chatType === "group") {
    if (
      hasExistingGroupThread(options.dbPath, options.chatId, anchor) ||
      isTopicGroupChat(options.dbPath, options.chatId)
    ) {
      return "thread";
    }
    return "quote";
  }
  return options.requestedMode;
}

export function readMessageThreadInfo(
  dbPath: string,
  msgId: string,
): { chatId: string; chatType: ChatType; anchor: string; inThread: boolean } | null {
  const trimmed = msgId.trim();
  if (!trimmed || !existsSync(dbPath)) return null;
  const db = openReadOnly(dbPath);
  try {
    const r = db
      .prepare(
        `SELECT m.chat_id,
                COALESCE(NULLIF(m.chat_type, 0), c.chat_type, 0) AS chat_type,
                m.scope, m.anchor, m.root_id, m.position
         FROM messages m
         LEFT JOIN chats c ON c.chat_id = m.chat_id
         WHERE m.msg_id = ?
         ORDER BY m.id DESC
         LIMIT 1`,
      )
      .get(trimmed) as Record<string, unknown> | undefined;
    if (!r) return null;
    const chatId = String(r.chat_id ?? "");
    const chatTypeNum = Number(r.chat_type ?? 0);
    const scope = String(r.scope ?? "chat");
    const rootId = String(r.root_id ?? "");
    const rawAnchor = String(r.anchor ?? "");
    const position = Number(r.position ?? 0);
    let chatType: ChatType = CHAT_TYPE_MAP[chatTypeNum] ?? "unknown";
    if (
      chatType === "group" &&
      ((scope === "topic" && !rootId) || queryTopicGroupChatIdsInDb(db, [chatId]).has(chatId))
    ) {
      chatType = "topic_group";
    }
    const anchor = resolveEffectiveAnchor({ chatType, anchor: rawAnchor, rootId, position });
    return {
      chatId,
      chatType,
      anchor,
      inThread: isMessageInThread({ chatType, anchor, rootId, position }),
    };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

const AT_ALL_TEXT_RE = /@所有人|(?:^|[^\w])@all(?=$|[^\w.])/i;

export function hasAtAllText(content: string): boolean {
  return AT_ALL_TEXT_RE.test(content || "");
}

export interface AtMentionResult {
  atMeDirect: boolean;
  atAll: boolean;
  hasMentionMeta: boolean;
}

export function detectAtMention(
  content: string,
  contentDataRaw: string,
  myNames: Set<string>,
  myUserId: string,
): AtMentionResult {
  const text = content || "";
  const atAllText = hasAtAllText(text);
  if (!contentDataRaw) {
    return { atMeDirect: false, atAll: atAllText, hasMentionMeta: false };
  }
  let data: unknown;
  try {
    data = JSON.parse(contentDataRaw);
  } catch {
    return { atMeDirect: false, atAll: atAllText, hasMentionMeta: false };
  }
  if (!data || typeof data !== "object") {
    return { atMeDirect: false, atAll: atAllText, hasMentionMeta: false };
  }
  const record = data as Record<string, unknown>;
  const hasMyName = [...myNames].some((name) => Boolean(name) && text.includes(`@${name}`));

  if ("at_me" in record) {
    const flagged = Boolean(record.at_me);
    if (!flagged) {
      return { atMeDirect: false, atAll: atAllText, hasMentionMeta: false };
    }
    const atMeDirect = atAllText ? hasMyName : true;
    return { atMeDirect, atAll: atAllText, hasMentionMeta: true };
  }

  const rt = (record.richText ?? record.richtext) as Record<string, unknown> | undefined;
  if (!rt || typeof rt !== "object") {
    return { atMeDirect: false, atAll: atAllText, hasMentionMeta: false };
  }

  const atIds = Array.isArray(rt.atIds) ? rt.atIds.map((x) => String(x)) : [];
  const elements = (rt.elements as Record<string, unknown> | undefined)?.dictionary as
    | Record<string, Record<string, unknown>>
    | undefined;
  const hasTag5 =
    elements && typeof elements === "object"
      ? Object.values(elements).some((v) => v && typeof v === "object" && v.tag === 5)
      : false;

  const hasMentionMeta = atIds.length > 0 || hasTag5;
  if (!hasMentionMeta) {
    return { atMeDirect: false, atAll: atAllText, hasMentionMeta: false };
  }

  const atMeDirect = (Boolean(myUserId) && atIds.includes(myUserId)) || hasMyName;
  return { atMeDirect, atAll: atAllText, hasMentionMeta: true };
}

export function detectAtMe(
  content: string,
  contentDataRaw: string,
  myNames: Set<string>,
  myUserId: string,
  options?: { ignoreAtAll?: boolean },
): boolean {
  const { atMeDirect, atAll, hasMentionMeta } = detectAtMention(
    content,
    contentDataRaw,
    myNames,
    myUserId,
  );
  if (atMeDirect) return true;
  if (options?.ignoreAtAll) return false;
  return hasMentionMeta && atAll;
}

export function queryLatestRow(
  dbPath: string,
): { id: number; msgId: string; createTime: number } | null {
  if (!existsSync(dbPath)) return null;
  const db = openReadOnly(dbPath);
  try {
    const row = db
      .prepare("SELECT id, msg_id, create_time FROM messages ORDER BY id DESC LIMIT 1")
      .get() as { id?: number; msg_id?: string; create_time?: number } | undefined;
    if (!row) return { id: 0, msgId: "", createTime: 0 };
    return {
      id: Number(row.id ?? 0),
      msgId: String(row.msg_id ?? ""),
      createTime: Number(row.create_time ?? 0),
    };
  } finally {
    db.close();
  }
}

export function queryMyNamesFromDb(dbPath: string, myUserId: string): string[] {
  if (!myUserId || !existsSync(dbPath)) return [];
  const db = openReadOnly(dbPath);
  try {
    const rows = db
      .prepare(
        "SELECT DISTINCT sender_name FROM messages WHERE sender_id = ? AND sender_name != '' AND sender_name != '我' LIMIT 5",
      )
      .all(myUserId) as Array<{ sender_name?: string }>;
    return rows.map((r) => String(r.sender_name ?? "").trim()).filter(Boolean);
  } catch {
    return [];
  } finally {
    db.close();
  }
}

export interface NewRowsBatch {
  rows: RawLarkMessage[];
  agentSentIds: Set<string>;
  nonSelfChats: Set<string>;
}

export function queryNewRows(
  dbPath: string,
  afterId: number,
  myUserId: string,
  myNames: Set<string>,
  batchSize = 100,
): NewRowsBatch {
  if (!existsSync(dbPath)) {
    return { rows: [], agentSentIds: new Set(), nonSelfChats: new Set() };
  }

  const db = openReadOnly(dbPath);
  try {
    const rawRows = db
      .prepare(
        `SELECT m.id, m.msg_id, m.chat_id, m.chat_name, m.chat_type, m.scope, m.anchor,
                m.root_id, m.parent_id, m.sender_id, m.sender_name, m.msg_type,
                m.msg_type_name, m.content, m.content_data, m.position, m.create_time,
                m.direction, COALESCE(NULLIF(m.chat_name, ''), c.name, '') AS resolved_chat_name
         FROM messages m
         LEFT JOIN chats c ON c.chat_id = m.chat_id
         WHERE m.id > ?
         ORDER BY m.id ASC
         LIMIT ?`,
      )
      .all(afterId, batchSize) as Array<Record<string, unknown>>;

    if (rawRows.length === 0) {
      return { rows: [], agentSentIds: new Set(), nonSelfChats: new Set() };
    }

    const msgIds = rawRows.map((r) => String(r.msg_id ?? "")).filter(Boolean);
    const agentSentIds = new Set<string>();
    if (msgIds.length > 0) {
      try {
        const placeholders = msgIds.map(() => "?").join(",");
        const sentRows = db
          .prepare(`SELECT msg_id FROM agent_sent WHERE msg_id IN (${placeholders})`)
          .all(...msgIds) as Array<{ msg_id?: string }>;
        for (const r of sentRows) {
          if (r.msg_id) agentSentIds.add(String(r.msg_id));
        }
      } catch {
        // agent_sent table may not exist yet
      }
    }

    const p2pOwnChats = new Set<string>();
    for (const r of rawRows) {
      const chatType = Number(r.chat_type ?? 0);
      const senderId = String(r.sender_id ?? "");
      const direction = String(r.direction ?? "in");
      if (chatType === 1 && ((myUserId && senderId === myUserId) || direction === "out")) {
        p2pOwnChats.add(String(r.chat_id ?? ""));
      }
    }

    const nonSelfChats = new Set<string>();
    if (p2pOwnChats.size > 0 && myUserId) {
      const chatList = [...p2pOwnChats];
      const chatPlaceholders = chatList.map(() => "?").join(",");
      const sysList = [...SYSTEM_SENDER_IDS];
      const sysPlaceholders = sysList.map(() => "?").join(",");
      try {
        const otherRows = db
          .prepare(
            `SELECT DISTINCT chat_id FROM messages
             WHERE chat_id IN (${chatPlaceholders})
               AND sender_id != '' AND sender_id != ?
               AND sender_id NOT IN (${sysPlaceholders})
               AND COALESCE(msg_type, 0) != 6`,
          )
          .all(...chatList, myUserId, ...sysList) as Array<{ chat_id?: string }>;
        for (const r of otherRows) {
          if (r.chat_id) nonSelfChats.add(String(r.chat_id));
        }
      } catch {
        // Ignore fallback failure
      }
    }

    const effectiveNames = new Set(myNames);
    if (myUserId) {
      for (const r of rawRows) {
        if (String(r.sender_id ?? "") === myUserId) {
          const sname = String(r.sender_name ?? "").trim();
          if (sname && sname !== "我") effectiveNames.add(sname);
        }
      }
    }

    const groupChatIds = new Set<string>();
    const topicGroupChats = new Set<string>();
    for (const r of rawRows) {
      const chatTypeNum = Number(r.chat_type ?? 0);
      const cid = String(r.chat_id ?? "");
      if (chatTypeNum === 2 && cid) {
        if (String(r.scope || "") === "topic" && !String(r.root_id || "")) {
          topicGroupChats.add(cid);
        } else {
          groupChatIds.add(cid);
        }
      }
    }
    const remainingGroupIds = [...groupChatIds].filter((cid) => !topicGroupChats.has(cid));
    if (remainingGroupIds.length > 0) {
      for (const cid of queryTopicGroupChatIdsInDb(db, remainingGroupIds)) {
        topicGroupChats.add(cid);
      }
    }

    const rows: RawLarkMessage[] = rawRows.map((r) => {
      const chatTypeNum = Number(r.chat_type ?? 0);
      const chatId = String(r.chat_id ?? "");
      const rawContent = String(r.content ?? "");
      const contentData = String(r.content_data ?? "");
      const msgType = Number(r.msg_type ?? 0);
      const content = formatStoredMessageContent(rawContent, contentData, msgType).content;
      const chatName = String(r.resolved_chat_name || r.chat_name || "");
      const mention = detectAtMention(content, contentData, effectiveNames, myUserId);
      const baseChatType: ChatType = CHAT_TYPE_MAP[chatTypeNum] ?? "unknown";
      const chatType: ChatType =
        baseChatType === "group" && topicGroupChats.has(chatId) ? "topic_group" : baseChatType;
      const rootId = String(r.root_id || "");
      const position = Number(r.position ?? 0);
      const anchor = resolveEffectiveAnchor({
        chatType,
        anchor: String(r.anchor || ""),
        rootId,
        position,
      });
      return {
        id: Number(r.id ?? 0),
        msgId: String(r.msg_id ?? ""),
        chatId,
        chatName,
        chatTypeNum,
        chatType,
        scope: String(r.scope || "chat"),
        anchor,
        rootId,
        parentId: String(r.parent_id || ""),
        senderId: String(r.sender_id || ""),
        senderName: String(r.sender_name || ""),
        msgType,
        msgTypeName: String(r.msg_type_name || ""),
        content,
        contentData,
        position,
        createTime: Number(r.create_time ?? 0),
        direction: String(r.direction || "in"),
        atMe: mention.atMeDirect || (mention.hasMentionMeta && mention.atAll),
        atMeDirect: mention.atMeDirect,
        atAll: mention.atAll,
        mentionsOthers: mention.hasMentionMeta && !mention.atMeDirect && !mention.atAll,
      };
    });

    return { rows, agentSentIds, nonSelfChats };
  } finally {
    db.close();
  }
}

export interface QuotedMessageSummary {
  msgId: string;
  senderId: string;
  senderName: string;
  direction: string;
  content: string;
  createTime: number;
  anchor: string;
  parentId?: string;
  msgType?: number;
  needsCardHydration?: boolean;
}

function queryMessagesByIdsInDb(
  db: DatabaseSync,
  msgIds: Iterable<string>,
): Map<string, QuotedMessageSummary> {
  const unique = [...new Set([...msgIds].map((id) => id.trim()).filter(Boolean))];
  const out = new Map<string, QuotedMessageSummary>();
  if (unique.length === 0) return out;
  const placeholders = unique.map(() => "?").join(",");
  const selectCols = (cols: string): Array<Record<string, unknown>> =>
    db
      .prepare(`SELECT ${cols} FROM messages WHERE msg_id IN (${placeholders})`)
      .all(...unique) as Array<Record<string, unknown>>;

  let rows: Array<Record<string, unknown>>;
  try {
    rows = selectCols(
      "msg_id, sender_id, sender_name, direction, content, content_data, msg_type, create_time, anchor, parent_id",
    );
  } catch {
    try {
      rows = selectCols(
        "msg_id, sender_id, sender_name, direction, content, create_time, anchor, parent_id",
      );
    } catch {
      try {
        rows = selectCols(
          "msg_id, sender_id, sender_name, direction, content, create_time, anchor",
        );
      } catch {
        return out;
      }
    }
  }

  for (const r of rows) {
    const mid = String(r.msg_id ?? "").trim();
    if (!mid || out.has(mid)) continue;
    const rawContent = String(r.content ?? "");
    const contentData = String(r.content_data ?? "");
    const msgType = Number(r.msg_type ?? 0);
    const formatted = formatStoredMessageContent(rawContent, contentData, msgType);
    const parentId =
      typeof r.parent_id === "string" && r.parent_id.trim() ? r.parent_id.trim() : "";
    out.set(mid, {
      msgId: mid,
      senderId: String(r.sender_id ?? ""),
      senderName: String(r.sender_name ?? ""),
      direction: String(r.direction ?? "in"),
      content: formatted.content,
      createTime: Number(r.create_time ?? 0),
      anchor: String(r.anchor ?? ""),
      ...(parentId ? { parentId } : {}),
      ...(msgType ? { msgType } : {}),
      ...(formatted.needsRemoteHydration ? { needsCardHydration: true } : {}),
    });
  }
  return out;
}

export function readMessagesByIds(
  dbPath: string,
  msgIds: Iterable<string>,
): Map<string, QuotedMessageSummary> {
  if (!existsSync(dbPath)) return new Map();
  const unique = [...new Set([...msgIds].map((id) => id.trim()).filter(Boolean))];
  if (unique.length === 0) return new Map();
  const db = openReadOnly(dbPath);
  try {
    return queryMessagesByIdsInDb(db, unique);
  } catch {
    return new Map();
  } finally {
    db.close();
  }
}

export function readMessageById(dbPath: string, msgId: string): QuotedMessageSummary | null {
  const trimmed = msgId.trim();
  if (!existsSync(dbPath) || !trimmed) return null;
  return readMessagesByIds(dbPath, [trimmed]).get(trimmed) ?? null;
}

export function readRecentMessages(
  dbPath: string,
  chatId: string,
  limit = 20,
  anchor?: string,
): Array<{
  msgId: string;
  senderId: string;
  senderName: string;
  direction: string;
  content: string;
  createTime: number;
  anchor: string;
  parentId: string;
  quotedMessage?: QuotedMessageSummary;
  position: number;
  inThread: boolean;
  msgType: number;
  needsCardHydration: boolean;
}> {
  if (!existsSync(dbPath)) return [];
  const capped = Math.max(1, Math.min(limit, 100));
  const db = openReadOnly(dbPath);
  try {
    const queryRows = (cols: string): Array<Record<string, unknown>> => {
      const sql = anchor
        ? `SELECT ${cols}
           FROM messages
           WHERE chat_id = ? AND (anchor = ? OR root_id = ? OR msg_id = ?)
           ORDER BY create_time DESC, id DESC
           LIMIT ?`
        : `SELECT ${cols}
           FROM messages
           WHERE chat_id = ?
           ORDER BY create_time DESC, id DESC
           LIMIT ?`;
      return (
        anchor
          ? db.prepare(sql).all(chatId, anchor, anchor, anchor, capped)
          : db.prepare(sql).all(chatId, capped)
      ) as Array<Record<string, unknown>>;
    };
    let rows: Array<Record<string, unknown>>;
    try {
      rows = queryRows(
        "msg_id, sender_id, sender_name, direction, content, content_data, msg_type, create_time, anchor, root_id, parent_id, position",
      );
    } catch {
      try {
        rows = queryRows(
          "msg_id, sender_id, sender_name, direction, content, content_data, msg_type, create_time, anchor, parent_id, position",
        );
      } catch {
        try {
          rows = queryRows(
            "msg_id, sender_id, sender_name, direction, content, content_data, msg_type, create_time, anchor, position",
          );
        } catch {
          try {
            rows = queryRows(
              "msg_id, sender_id, sender_name, direction, content, create_time, anchor, parent_id, position",
            );
          } catch {
            try {
              rows = queryRows(
                "msg_id, sender_id, sender_name, direction, content, create_time, anchor, position",
              );
            } catch {
              rows = queryRows("msg_id, sender_id, sender_name, direction, content, create_time, anchor");
            }
          }
        }
      }
    }
    const isTopicGroup = queryTopicGroupChatIdsInDb(db, [chatId]).has(chatId);
    const parentIds = new Set<string>();
    for (const r of rows) {
      const msgId = String(r.msg_id ?? "").trim();
      const pid = typeof r.parent_id === "string" ? r.parent_id.trim() : "";
      if (pid && pid !== msgId) parentIds.add(pid);
    }
    const quotedMap = parentIds.size > 0 ? queryMessagesByIdsInDb(db, parentIds) : new Map();

    return rows.reverse().map((r) => {
      const msgId = String(r.msg_id ?? "");
      const rawAnchor = String(r.anchor ?? "");
      const rawRootId = typeof r.root_id === "string" ? r.root_id.trim() : "";
      const rawParentId = typeof r.parent_id === "string" ? r.parent_id.trim() : "";
      const parentId = rawParentId && rawParentId !== msgId ? rawParentId : "";
      const quotedMessage = parentId ? quotedMap.get(parentId) : undefined;
      const position = Number(r.position ?? 0);
      const msgAnchor = rawAnchor || (position < 0 ? rawRootId : "");
      const msgType = Number(r.msg_type ?? 0);
      const rawContent = String(r.content ?? "");
      const contentData = String(r.content_data ?? "");
      const formatted = formatStoredMessageContent(rawContent, contentData, msgType);
      return {
        msgId,
        senderId: String(r.sender_id ?? ""),
        senderName: String(r.sender_name ?? ""),
        direction: String(r.direction ?? "in"),
        content: formatted.content,
        createTime: Number(r.create_time ?? 0),
        anchor: msgAnchor,
        parentId,
        ...(quotedMessage ? { quotedMessage } : {}),
        position,
        inThread: Boolean(msgAnchor) && (isTopicGroup || position < 0),
        msgType,
        needsCardHydration: formatted.needsRemoteHydration,
      };
    });
  } finally {
    db.close();
  }
}

export function readChatTimeline(
  dbPath: string,
  chatId: string,
  options: {
    limit?: number;
    beforeCreateTime?: number;
    beforeId?: number;
    anchor?: string;
    myUserId?: string;
    myNames?: Set<string>;
    ignoreAtAll?: boolean;
  } = {},
): {
  hasMore: boolean;
  messages: Array<{
    id: number;
    msgId: string;
    senderId: string;
    senderName: string;
    direction: "in" | "out";
    content: string;
    createTime: number;
    anchor: string;
    parentId?: string;
    quotedMessage?: {
      msgId: string;
      senderId: string;
      senderName: string;
      direction: "in" | "out";
      content: string;
      createTime: number;
    };
    msgType: number;
    isAgentSent: boolean;
    atMe: boolean;
  }>;
} {
  if (!existsSync(dbPath)) return { hasMore: false, messages: [] };
  const limit = Math.max(1, Math.min(options.limit ?? 35, 100));
  const myUserId = options.myUserId ?? "";
  const myNames = options.myNames ?? new Set<string>();
  const db = openReadOnly(dbPath);
  try {
    const hasCursor =
      options.beforeCreateTime !== undefined && options.beforeId !== undefined;
    const anchorFilter = options.anchor?.trim() ?? "";
    const queryTimelineRows = (cols: string): Array<Record<string, unknown>> => {
      const conditions = ["chat_id = ?"];
      const params: Array<string | number> = [chatId];
      if (anchorFilter) {
        conditions.push("(anchor = ? OR root_id = ? OR msg_id = ?)");
        params.push(anchorFilter, anchorFilter, anchorFilter);
      }
      if (hasCursor) {
        conditions.push("(create_time < ? OR (create_time = ? AND id < ?))");
        params.push(options.beforeCreateTime!, options.beforeCreateTime!, options.beforeId!);
      }
      const sql = `SELECT ${cols}
           FROM messages
           WHERE ${conditions.join("\n             AND ")}
           ORDER BY create_time DESC, position DESC, id DESC
           LIMIT ?`;
      params.push(limit + 1);
      return db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    };
    let rawRows: Array<Record<string, unknown>>;
    try {
      rawRows = queryTimelineRows(
        "id, msg_id, sender_id, sender_name, direction, content, content_data, create_time, anchor, root_id, parent_id, msg_type, position",
      );
    } catch {
      rawRows = queryTimelineRows(
        "id, msg_id, sender_id, sender_name, direction, content, content_data, create_time, anchor, msg_type, position",
      );
    }

    const hasMore = rawRows.length > limit;
    const sliced = hasMore ? rawRows.slice(0, limit) : rawRows;
    sliced.reverse();

    const msgIds = sliced.map((r) => String(r.msg_id ?? "")).filter(Boolean);
    const agentSentIds = new Set<string>();
    if (msgIds.length > 0) {
      try {
        const placeholders = msgIds.map(() => "?").join(",");
        const sentRows = db
          .prepare(`SELECT msg_id FROM agent_sent WHERE msg_id IN (${placeholders})`)
          .all(...msgIds) as Array<{ msg_id?: string }>;
        for (const r of sentRows) {
          if (r.msg_id) agentSentIds.add(String(r.msg_id));
        }
      } catch {
        // ignore if agent_sent table does not exist
      }
    }

    const parentIds = new Set<string>();
    for (const r of sliced) {
      const mid = String(r.msg_id ?? "").trim();
      const pid = typeof r.parent_id === "string" ? r.parent_id.trim() : "";
      if (pid && pid !== mid) parentIds.add(pid);
    }
    const quotedMap = parentIds.size > 0 ? queryMessagesByIdsInDb(db, parentIds) : new Map();

    const effectiveNames = new Set(myNames);
    if (myUserId) {
      for (const r of sliced) {
        if (String(r.sender_id ?? "") === myUserId) {
          const sname = String(r.sender_name ?? "").trim();
          if (sname && sname !== "我") effectiveNames.add(sname);
        }
      }
    }

    const messages = sliced.map((r) => {
      const msgId = String(r.msg_id ?? "");
      const senderId = String(r.sender_id ?? "");
      const rawContent = String(r.content ?? "");
      const contentData = String(r.content_data ?? "");
      const msgType = Number(r.msg_type ?? 0);
      const content = formatStoredMessageContent(rawContent, contentData, msgType).content;
      const rawDir = String(r.direction ?? "in");
      const direction: "in" | "out" =
        rawDir === "out" || (Boolean(myUserId) && senderId === myUserId) ? "out" : "in";
      const rawParentId = typeof r.parent_id === "string" ? r.parent_id.trim() : "";
      const parentId = rawParentId && rawParentId !== msgId ? rawParentId : "";
      const quotedRaw = parentId ? quotedMap.get(parentId) : undefined;
      const quotedMessage = quotedRaw
        ? {
            msgId: quotedRaw.msgId,
            senderId: quotedRaw.senderId,
            senderName: quotedRaw.senderName,
            direction: (
              quotedRaw.direction === "out" ||
              (Boolean(myUserId) && quotedRaw.senderId === myUserId)
                ? "out"
                : "in"
            ) as "in" | "out",
            content: quotedRaw.content,
            createTime: quotedRaw.createTime,
          }
        : undefined;
      const rawAnchor = String(r.anchor ?? "");
      const rawRootId = typeof r.root_id === "string" ? r.root_id.trim() : "";
      const position = Number(r.position ?? 0);
      return {
        id: Number(r.id ?? 0),
        msgId,
        senderId,
        senderName: String(r.sender_name ?? ""),
        direction,
        content,
        createTime: Number(r.create_time ?? 0),
        anchor: rawAnchor || (position < 0 ? rawRootId : ""),
        ...(parentId ? { parentId } : {}),
        ...(quotedMessage ? { quotedMessage } : {}),
        msgType,
        isAgentSent: agentSentIds.has(msgId),
        atMe:
          direction === "in" &&
          detectAtMe(content, contentData, effectiveNames, myUserId, {
            ignoreAtAll: options.ignoreAtAll,
          }),
      };
    });

    return { hasMore, messages };
  } finally {
    db.close();
  }
}

export function resolveChatMetaFromDb(
  dbPath: string,
  chatId: string,
  myUserId = "",
): { chatName: string; chatType: ChatType } | null {
  if (!existsSync(dbPath) || !chatId) return null;
  const db = openReadOnly(dbPath);
  try {
    const chatRow = db
      .prepare("SELECT name, chat_type FROM chats WHERE chat_id = ? LIMIT 1")
      .get(chatId) as { name?: string; chat_type?: number } | undefined;

    const msgMeta = db
      .prepare(
        "SELECT chat_name, chat_type FROM messages WHERE chat_id = ? ORDER BY create_time DESC, id DESC LIMIT 1",
      )
      .get(chatId) as { chat_name?: string; chat_type?: number } | undefined;

    const rawTypeNum = Number(chatRow?.chat_type ?? msgMeta?.chat_type ?? 0);
    let chatType: ChatType = CHAT_TYPE_MAP[rawTypeNum] ?? "unknown";
    if (chatType === "group" && queryTopicGroupChatIdsInDb(db, [chatId]).has(chatId)) {
      chatType = "topic_group";
    }
    let chatName = String(chatRow?.name || msgMeta?.chat_name || "").trim();

    if (chatType === "p2p" && (!chatName || chatName === "系统消息" || chatName === chatId)) {
      const otherSender = db
        .prepare(
          `SELECT sender_name FROM messages
           WHERE chat_id = ?
             AND sender_id != '' AND sender_id != ?
             AND sender_id != '1'
             AND COALESCE(msg_type, 0) != 6
             AND sender_name != '' AND sender_name != '我'
           ORDER BY create_time DESC, id DESC
           LIMIT 1`,
        )
        .get(chatId, myUserId) as { sender_name?: string } | undefined;

      if (otherSender?.sender_name) {
        chatName = String(otherSender.sender_name).trim();
      } else {
        const ownMsg = db
          .prepare(
            `SELECT sender_name FROM messages
             WHERE chat_id = ? AND (sender_id = ? OR direction = 'out')
             LIMIT 1`,
          )
          .get(chatId, myUserId) as { sender_name?: string } | undefined;
        if (ownMsg) {
          const ownName = String(ownMsg.sender_name || "").trim();
          chatName = ownName && ownName !== "我" ? `${ownName}（和自己的会话）` : "和自己的会话";
        }
      }
    }

    if (!chatName && chatType === "unknown") return null;
    return { chatName: chatName || chatId, chatType };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export function searchLocalChats(
  dbPath: string,
  query: string,
  limit = 20,
): Array<{ chatId: string; name: string; chatType: ChatType }> {
  if (!existsSync(dbPath)) return [];
  const capped = Math.max(1, Math.min(limit, 50));
  const db = openReadOnly(dbPath);
  try {
    const trimmed = query.trim();
    const rows = (
      trimmed
        ? db
            .prepare(
              `SELECT chat_id, name, chat_type FROM chats
               WHERE name LIKE ? OR chat_id LIKE ?
               ORDER BY updated_at DESC
               LIMIT ?`,
            )
            .all(`%${trimmed}%`, `%${trimmed}%`, capped)
        : db
            .prepare(
              `SELECT chat_id, name, chat_type FROM chats
               ORDER BY updated_at DESC
               LIMIT ?`,
            )
            .all(capped)
    ) as Array<Record<string, unknown>>;

    const groupIds = rows
      .filter((r) => Number(r.chat_type ?? 0) === 2)
      .map((r) => String(r.chat_id ?? ""));
    const topicGroupChats = queryTopicGroupChatIdsInDb(db, groupIds);
    return rows.map((r) => {
      const cid = String(r.chat_id ?? "");
      const baseType: ChatType = CHAT_TYPE_MAP[Number(r.chat_type ?? 0)] ?? "unknown";
      return {
        chatId: cid,
        name: String(r.name ?? ""),
        chatType: baseType === "group" && topicGroupChats.has(cid) ? "topic_group" : baseType,
      };
    });
  } finally {
    db.close();
  }
}

const STYLE_SAMPLE_URL_RE = /https?:\/\/|www\./i;
const STYLE_SAMPLE_EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const STYLE_SAMPLE_TAG_RE =
  /^\[.*\]$|\[富文本\]|\[图片\]|\[卡片\]|\[文件\]|\[视频\]|\[语音\]|\[合并转发\]|\[系统消息\]|\[分享日程\]|（已编辑）/;
const STYLE_SAMPLE_BOT_OR_CMD_RE = /^@.*机器人|^\/\w+/;
const STYLE_SAMPLE_SECRET_TOKEN_RE =
  /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{8,}\b/;
const STYLE_SAMPLE_LONG_DIGITS_RE = /\b\d{6,}\b/;
const STYLE_SAMPLE_HAS_CJK_RE = /[\u4e00-\u9fff].*[\u4e00-\u9fff]/;

export function isSafeStyleSample(raw: string): boolean {
  const text = (raw || "").trim();
  if (text.length < 3 || text.length > 60) return false;
  if (text.split("\n").length > 2) return false;
  if (STYLE_SAMPLE_URL_RE.test(text)) return false;
  if (STYLE_SAMPLE_EMAIL_RE.test(text)) return false;
  if (STYLE_SAMPLE_TAG_RE.test(text)) return false;
  if (STYLE_SAMPLE_BOT_OR_CMD_RE.test(text)) return false;
  if (STYLE_SAMPLE_SECRET_TOKEN_RE.test(text)) return false;
  if (STYLE_SAMPLE_LONG_DIGITS_RE.test(text)) return false;
  if (!STYLE_SAMPLE_HAS_CJK_RE.test(text)) return false;
  return true;
}

export interface OwnerStyleSamples {
  sameChat: string[];
  recent: string[];
}

export function readOwnerStyleSamples(
  dbPath: string,
  options: {
    chatId?: string;
    myUserId?: string;
    limit?: number;
  } = {},
): OwnerStyleSamples {
  if (!existsSync(dbPath)) return { sameChat: [], recent: [] };
  const limit = Math.max(1, Math.min(options.limit ?? 6, 12));
  const sameChatCap = Math.min(4, limit);
  const db = openReadOnly(dbPath);
  try {
    const agentSentIds = new Set<string>();
    try {
      const sentRows = db
        .prepare("SELECT msg_id FROM agent_sent ORDER BY rowid DESC LIMIT 500")
        .all() as Array<{ msg_id?: string }>;
      for (const r of sentRows) {
        if (r.msg_id) agentSentIds.add(String(r.msg_id));
      }
    } catch {
      // agent_sent table may not exist yet
    }

    const collectFromRows = (
      rows: Array<Record<string, unknown>>,
      seen: Set<string>,
      cap: number,
    ): string[] => {
      const out: string[] = [];
      for (const r of rows) {
        const msgId = String(r.msg_id ?? "");
        if (msgId && agentSentIds.has(msgId)) continue;
        const normalized = String(r.content ?? "")
          .replace(/\s+/g, " ")
          .trim();
        if (!normalized || seen.has(normalized)) continue;
        if (!isSafeStyleSample(normalized)) continue;
        seen.add(normalized);
        out.push(normalized);
        if (out.length >= cap) break;
      }
      return out;
    };

    const seen = new Set<string>();
    const sameChat: string[] = [];
    const myUid = options.myUserId?.trim() || "";

    if (options.chatId) {
      const sameChatRows = (
        myUid
          ? db
              .prepare(
                `SELECT msg_id, content FROM messages
                 WHERE chat_id = ? AND (direction = 'out' OR sender_id = ?) AND COALESCE(msg_type, 0) IN (2, 4)
                 ORDER BY create_time DESC, id DESC
                 LIMIT 40`,
              )
              .all(options.chatId, myUid)
          : db
              .prepare(
                `SELECT msg_id, content FROM messages
                 WHERE chat_id = ? AND direction = 'out' AND COALESCE(msg_type, 0) IN (2, 4)
                 ORDER BY create_time DESC, id DESC
                 LIMIT 40`,
              )
              .all(options.chatId)
      ) as Array<Record<string, unknown>>;
      sameChat.push(...collectFromRows(sameChatRows, seen, sameChatCap));
    }

    const remaining = Math.max(0, limit - sameChat.length);
    const recent: string[] = [];
    if (remaining > 0) {
      const globalRows = (
        myUid
          ? db
              .prepare(
                `SELECT msg_id, content FROM messages
                 WHERE (direction = 'out' OR sender_id = ?) AND COALESCE(msg_type, 0) IN (2, 4)
                 ORDER BY create_time DESC, id DESC
                 LIMIT 80`,
              )
              .all(myUid)
          : db
              .prepare(
                `SELECT msg_id, content FROM messages
                 WHERE direction = 'out' AND COALESCE(msg_type, 0) IN (2, 4)
                 ORDER BY create_time DESC, id DESC
                 LIMIT 80`,
              )
              .all()
      ) as Array<Record<string, unknown>>;
      recent.push(...collectFromRows(globalRows, seen, remaining));
    }

    return { sameChat, recent };
  } catch {
    return { sameChat: [], recent: [] };
  } finally {
    db.close();
  }
}

export interface LocalChatSearchItem {
  chatId: string;
  name: string;
  chatType: ChatType;
}

export function searchLocalChatsDetailed(
  dbPath: string,
  query: string,
  options: { myUserId?: string; limit?: number; chatTypeFilter?: "all" | "p2p" | "group" } = {},
): LocalChatSearchItem[] {
  if (!existsSync(dbPath)) return [];
  const limit = Math.max(1, Math.min(options.limit ?? 30, 60));
  const myUserId = options.myUserId?.trim() ?? "";
  const chatTypeFilter = options.chatTypeFilter ?? "all";
  const trimmed = query.trim().toLowerCase().replace(/\s+/g, " ");
  const db = openReadOnly(dbPath);
  try {
    // Gather chats from chats table plus any chat_id seen only in messages, resolving p2p names.
    const rows = db
      .prepare(
        `WITH msg_agg AS (
           SELECT
             chat_id,
             MAX(chat_type) AS msg_chat_type,
             MAX(CASE WHEN chat_name != '' AND chat_name != '系统消息' THEN chat_name ELSE '' END) AS msg_chat_name,
             MAX(CASE
               WHEN sender_id != '' AND sender_id != ? AND sender_id != '1'
                    AND COALESCE(msg_type, 0) != 6
                    AND sender_name != '' AND sender_name != '我'
               THEN sender_name ELSE ''
             END) AS other_sender_name,
             MAX(create_time) AS last_ts
           FROM messages
           GROUP BY chat_id
         )
         SELECT
           c.chat_id AS chat_id,
           COALESCE(NULLIF(NULLIF(c.name, ''), '系统消息'), NULLIF(m.msg_chat_name, ''), NULLIF(m.other_sender_name, ''), c.chat_id) AS resolved_name,
           COALESCE(NULLIF(c.chat_type, 0), m.msg_chat_type, 0) AS chat_type,
           COALESCE(m.last_ts, 0) AS last_ts,
           c.updated_at AS updated_at
         FROM chats c
         LEFT JOIN msg_agg m ON m.chat_id = c.chat_id
         UNION
         SELECT
           m.chat_id AS chat_id,
           COALESCE(NULLIF(m.msg_chat_name, ''), NULLIF(m.other_sender_name, ''), m.chat_id) AS resolved_name,
           COALESCE(m.msg_chat_type, 0) AS chat_type,
           COALESCE(m.last_ts, 0) AS last_ts,
           '' AS updated_at
         FROM msg_agg m
         LEFT JOIN chats c ON c.chat_id = m.chat_id
         WHERE c.chat_id IS NULL
         ORDER BY last_ts DESC, updated_at DESC
         LIMIT 500`,
      )
      .all(myUserId) as Array<Record<string, unknown>>;

    const seen = new Set<string>();
    const results: LocalChatSearchItem[] = [];
    for (const r of rows) {
      const chatId = String(r.chat_id ?? "").trim();
      if (!chatId || seen.has(chatId)) continue;
      const name = String(r.resolved_name ?? "").trim() || chatId;
      if (
        trimmed &&
        !name.toLowerCase().replace(/\s+/g, " ").includes(trimmed) &&
        !chatId.toLowerCase().includes(trimmed)
      ) {
        continue;
      }
      const chatType = CHAT_TYPE_MAP[Number(r.chat_type ?? 0)] ?? "unknown";
      if (chatTypeFilter === "p2p" && chatType !== "p2p") continue;
      if (chatTypeFilter === "group" && chatType !== "group" && chatType !== "topic_group") {
        continue;
      }
      seen.add(chatId);
      results.push({
        chatId,
        name,
        chatType,
      });
      if (results.length >= limit) break;
    }
    const groupIds = results.filter((c) => c.chatType === "group").map((c) => c.chatId);
    if (groupIds.length > 0) {
      const topicGroupChats = queryTopicGroupChatIdsInDb(db, groupIds);
      for (const item of results) {
        if (item.chatType === "group" && topicGroupChats.has(item.chatId)) {
          item.chatType = "topic_group";
        }
      }
    }
    return results;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

export interface LocalSenderSearchItem {
  senderId: string;
  name: string;
  recentChatName: string;
}

export function searchLocalSenders(
  dbPath: string,
  query: string,
  options: { myUserId?: string; limit?: number } = {},
): LocalSenderSearchItem[] {
  if (!existsSync(dbPath)) return [];
  const limit = Math.max(1, Math.min(options.limit ?? 30, 60));
  const myUserId = options.myUserId?.trim() ?? "";
  const trimmed = query.trim();
  const db = openReadOnly(dbPath);
  try {
    const sql = trimmed
      ? `SELECT
           m.sender_id AS sender_id,
           m.sender_name AS sender_name,
           COALESCE(NULLIF(m.chat_name, ''), c.name, '') AS recent_chat_name,
           MAX(m.create_time) AS last_ts
         FROM messages m
         LEFT JOIN chats c ON c.chat_id = m.chat_id
         WHERE m.sender_id != ''
           AND m.sender_id != '1'
           AND m.sender_id != ?
           AND m.sender_name != ''
           AND m.sender_name != '我'
           AND (m.sender_name LIKE ? OR m.sender_id LIKE ?)
         GROUP BY m.sender_id
         ORDER BY last_ts DESC
         LIMIT ?`
      : `SELECT
           m.sender_id AS sender_id,
           m.sender_name AS sender_name,
           COALESCE(NULLIF(m.chat_name, ''), c.name, '') AS recent_chat_name,
           MAX(m.create_time) AS last_ts
         FROM messages m
         LEFT JOIN chats c ON c.chat_id = m.chat_id
         WHERE m.sender_id != ''
           AND m.sender_id != '1'
           AND m.sender_id != ?
           AND m.sender_name != ''
           AND m.sender_name != '我'
         GROUP BY m.sender_id
         ORDER BY last_ts DESC
         LIMIT ?`;
    const rows = (
      trimmed
        ? db.prepare(sql).all(myUserId, `%${trimmed}%`, `%${trimmed}%`, limit)
        : db.prepare(sql).all(myUserId, limit)
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      senderId: String(r.sender_id ?? "").trim(),
      name: String(r.sender_name ?? "").trim(),
      recentChatName: String(r.recent_chat_name ?? "").trim(),
    }));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

export function findP2pChatIdBySenderId(dbPath: string, senderId: string): string | null {
  if (!existsSync(dbPath) || !senderId.trim()) return null;
  const db = openReadOnly(dbPath);
  try {
    const row = db
      .prepare(
        `SELECT chat_id FROM messages
         WHERE chat_type = 1 AND sender_id = ?
         ORDER BY create_time DESC, id DESC
         LIMIT 1`,
      )
      .get(senderId.trim()) as { chat_id?: string } | undefined;
    return row?.chat_id ? String(row.chat_id) : null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export function resolveLocalEntityLabels(
  dbPath: string,
  kind: "chat" | "sender",
  ids: string[],
  myUserId = "",
): Record<string, string> {
  const unique = [...new Set(ids.map((s) => s.trim()).filter(Boolean))];
  if (unique.length === 0 || !existsSync(dbPath)) return {};
  const result: Record<string, string> = {};
  if (kind === "chat") {
    for (const id of unique) {
      const meta = resolveChatMetaFromDb(dbPath, id, myUserId);
      if (meta?.chatName && meta.chatName !== id) {
        result[id] = meta.chatName;
      }
    }
    return result;
  }

  const db = openReadOnly(dbPath);
  try {
    const placeholders = unique.map(() => "?").join(",");
    const rows = db
      .prepare(
        `SELECT sender_id, sender_name FROM messages
         WHERE sender_id IN (${placeholders})
           AND sender_name != '' AND sender_name != '我'
         GROUP BY sender_id`,
      )
      .all(...unique) as Array<{ sender_id?: string; sender_name?: string }>;
    for (const r of rows) {
      const sid = String(r.sender_id ?? "").trim();
      const sname = String(r.sender_name ?? "").trim();
      if (sid && sname) result[sid] = sname;
    }
    return result;
  } catch {
    return {};
  } finally {
    db.close();
  }
}

export interface OwnerManualReplyCheck {
  replied: boolean;
  msgId?: string;
  content?: string;
  createTime?: number;
}

export function hasOwnerManualReplyAfter(
  dbPath: string,
  options: {
    chatId: string;
    afterCreateTime: number;
    myUserId?: string;
    anchor?: string;
    excludeMsgIds?: string[];
  },
): OwnerManualReplyCheck {
  if (!existsSync(dbPath) || !options.chatId || options.afterCreateTime <= 0) {
    return { replied: false };
  }
  const db = openReadOnly(dbPath);
  try {
    const myUid = options.myUserId?.trim() ?? "";
    const anchor = options.anchor?.trim() ?? "";
    const excludeSet = new Set((options.excludeMsgIds ?? []).filter(Boolean));

    const sql = anchor
      ? `SELECT msg_id, content, create_time FROM messages
         WHERE chat_id = ?
           AND create_time >= ?
           AND (direction = 'out' ${myUid ? "OR sender_id = ?" : ""})
           AND COALESCE(msg_type, 0) != 6
           AND (anchor = ? OR root_id = ? OR anchor = '')
         ORDER BY create_time DESC, id DESC
         LIMIT 15`
      : `SELECT msg_id, content, create_time FROM messages
         WHERE chat_id = ?
           AND create_time >= ?
           AND (direction = 'out' ${myUid ? "OR sender_id = ?" : ""})
           AND COALESCE(msg_type, 0) != 6
         ORDER BY create_time DESC, id DESC
         LIMIT 15`;

    const params: Array<string | number> = [options.chatId, options.afterCreateTime];
    if (myUid) params.push(myUid);
    if (anchor) params.push(anchor, anchor);

    const rows = db.prepare(sql).all(...params) as Array<{
      msg_id?: string;
      content?: string;
      create_time?: number;
    }>;
    if (rows.length === 0) return { replied: false };

    const msgIds = rows.map((r) => String(r.msg_id ?? "")).filter(Boolean);
    const agentSentIds = new Set<string>();
    if (msgIds.length > 0) {
      try {
        const placeholders = msgIds.map(() => "?").join(",");
        const sentRows = db
          .prepare(`SELECT msg_id FROM agent_sent WHERE msg_id IN (${placeholders})`)
          .all(...msgIds) as Array<{ msg_id?: string }>;
        for (const s of sentRows) {
          if (s.msg_id) agentSentIds.add(String(s.msg_id));
        }
      } catch {
        // agent_sent table may not exist yet
      }
    }

    for (const r of rows) {
      const mid = String(r.msg_id ?? "");
      if (!mid || excludeSet.has(mid) || agentSentIds.has(mid)) continue;
      return {
        replied: true,
        msgId: mid,
        content: String(r.content ?? ""),
        createTime: Number(r.create_time ?? 0),
      };
    }
    return { replied: false };
  } catch {
    return { replied: false };
  } finally {
    db.close();
  }
}

export type GroupFollowUpReason = "reply_to_me" | "topic_followup" | "recent_conversation";

export function checkGroupFollowUpSignal(
  dbPath: string,
  msg: Pick<
    RawLarkMessage,
    "id" | "chatId" | "senderId" | "parentId" | "rootId" | "anchor" | "createTime" | "mentionsOthers"
  > & { chatType?: RawLarkMessage["chatType"] },
  myUserId: string,
  options: { followUpWindowSec?: number; topicWindowSec?: number } = {},
): { isFollowUp: boolean; reason: GroupFollowUpReason | null } {
  if (!existsSync(dbPath) || !msg.chatId || msg.mentionsOthers) {
    return { isFollowUp: false, reason: null };
  }
  const followUpWindowSec = options.followUpWindowSec ?? 300;
  const topicWindowSec = options.topicWindowSec ?? 1800;
  const myUid = myUserId.trim();
  const db = openReadOnly(dbPath);
  try {
    // 1. Direct quote/reply to one of my messages
    if (msg.parentId) {
      const parent = db
        .prepare("SELECT direction, sender_id FROM messages WHERE msg_id = ? LIMIT 1")
        .get(msg.parentId) as { direction?: string; sender_id?: string } | undefined;
      if (
        parent &&
        (String(parent.direction ?? "") === "out" ||
          (myUid && String(parent.sender_id ?? "") === myUid))
      ) {
        return { isFollowUp: true, reason: "reply_to_me" };
      }
    }

    // 2. Reply in a topic/thread where I recently participated
    const threadKey = (msg.anchor || msg.rootId || "").trim();
    if (threadKey) {
      const minTopicTime = msg.createTime > 0 ? msg.createTime - topicWindowSec : 0;
      const myTopicRow = db
        .prepare(
          `SELECT id FROM messages
           WHERE chat_id = ?
             AND (anchor = ? OR root_id = ? OR msg_id = ?)
             AND (direction = 'out' ${myUid ? "OR sender_id = ?" : ""})
             AND create_time >= ?
           LIMIT 1`,
        )
        .get(
          ...(myUid
            ? [msg.chatId, threadKey, threadKey, threadKey, myUid, minTopicTime]
            : [msg.chatId, threadKey, threadKey, threadKey, minTopicTime]),
        );
      if (myTopicRow) {
        return { isFollowUp: true, reason: "topic_followup" };
      }
      // Never fall through to whole-chat recent_conversation across distinct topics/threads
      return { isFollowUp: false, reason: null };
    }

    // Topic groups are strictly organized by topics; never cross-match via whole-chat window
    if (msg.chatType === "topic_group") {
      return { isFollowUp: false, reason: null };
    }

    // 3. Recent conversation window in main group chat (main stream only, excluding sub-threads):
    //    I replied within followUpWindowSec and the same counterpart (or immediate responder) follows up.
    if (msg.createTime > 0) {
      const minTime = msg.createTime - followUpWindowSec;
      const recentRows = db
        .prepare(
          `SELECT id, sender_id, direction, create_time FROM messages
           WHERE chat_id = ?
             AND id < ?
             AND create_time >= ?
             AND COALESCE(msg_type, 0) != 6
             AND COALESCE(anchor, '') = ''
             AND COALESCE(root_id, '') = ''
           ORDER BY create_time DESC, id DESC
           LIMIT 10`,
        )
        .all(msg.chatId, msg.id, minTime) as Array<{
        id?: number;
        sender_id?: string;
        direction?: string;
        create_time?: number;
      }>;

      let interveningOthers = 0;
      let myOutIdx = -1;
      let myOutTime = 0;
      for (let i = 0; i < recentRows.length; i += 1) {
        const r = recentRows[i];
        const isMe =
          String(r.direction ?? "") === "out" || (myUid && String(r.sender_id ?? "") === myUid);
        if (isMe) {
          myOutIdx = i;
          myOutTime = Number(r.create_time ?? 0);
          break;
        }
        if (String(r.sender_id ?? "") !== msg.senderId) {
          interveningOthers += 1;
        }
      }

      if (myOutIdx >= 0) {
        const elapsed = msg.createTime - myOutTime;
        // Same person spoke right before my reply, or followed up immediately after my reply
        const samePersonPrior = recentRows
          .slice(myOutIdx + 1)
          .some((r) => String(r.sender_id ?? "") === msg.senderId);
        if (samePersonPrior && interveningOthers <= 1 && elapsed <= followUpWindowSec) {
          return { isFollowUp: true, reason: "recent_conversation" };
        }
        if (interveningOthers === 0 && elapsed <= Math.min(180, followUpWindowSec)) {
          return { isFollowUp: true, reason: "recent_conversation" };
        }
      }
    }

    return { isFollowUp: false, reason: null };
  } catch {
    return { isFollowUp: false, reason: null };
  } finally {
    db.close();
  }
}

export function resolveMentionUsersByNames(
  dbPath: string,
  chatId: string,
  names: string[],
): Array<{ userId: string; name: string }> {
  if (!existsSync(dbPath) || names.length === 0) return [];
  const uniqueNames = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  if (uniqueNames.length === 0) return [];

  const db = openReadOnly(dbPath);
  try {
    const out: Array<{ userId: string; name: string }> = [];
    const seenUserIds = new Set<string>();
    const stmt = db.prepare(
      `SELECT sender_id, sender_name,
              MAX(CASE WHEN chat_id = ? THEN 1 ELSE 0 END) AS in_target_chat,
              MAX(id) AS latest_id
       FROM messages
       WHERE sender_name = ?
         AND COALESCE(sender_id, '') != ''
         AND COALESCE(msg_type, 0) != 6
       GROUP BY sender_id, sender_name
       ORDER BY in_target_chat DESC, latest_id DESC
       LIMIT 5`,
    );

    for (const name of uniqueNames) {
      const rows = stmt.all(chatId, name) as Array<{
        sender_id?: string;
        sender_name?: string;
      }>;
      const match = rows.find((r) => /^\d+$/.test(String(r.sender_id ?? "").trim()));
      if (!match) continue;
      const userId = String(match.sender_id).trim();
      if (seenUserIds.has(userId)) continue;
      seenUserIds.add(userId);
      out.push({ userId, name });
    }
    return out;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

export interface RawLarkReactionEvent {
  id: number;
  msgId: string;
  userId: string;
  reactionType: string;
  isCancelled: boolean;
  updateTimeNs: string;
  createTime: number;
}

export function queryLatestReactionEventId(dbPath: string): number {
  if (!existsSync(dbPath)) return 0;
  const db = openReadOnly(dbPath);
  try {
    const row = db.prepare("SELECT MAX(id) AS max_id FROM reaction_events").get() as
      | { max_id?: number | null }
      | undefined;
    return Number(row?.max_id ?? 0) || 0;
  } catch {
    // Table may not exist yet on older LarkAgentX databases
    return 0;
  } finally {
    db.close();
  }
}

export function queryNewReactionEvents(
  dbPath: string,
  afterId: number,
  limit = 100,
): RawLarkReactionEvent[] {
  if (!existsSync(dbPath)) return [];
  const db = openReadOnly(dbPath);
  try {
    const rows = db
      .prepare(
        `SELECT id, msg_id, user_id, reaction_type, is_cancelled,
                CAST(update_time_ns AS TEXT) AS update_time_ns,
                create_time
         FROM reaction_events
         WHERE id > ?
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(afterId, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: Number(r.id ?? 0),
      msgId: String(r.msg_id ?? "").trim(),
      userId: String(r.user_id ?? "").trim(),
      reactionType: String(r.reaction_type ?? "").trim(),
      isCancelled: Number(r.is_cancelled ?? 0) !== 0,
      updateTimeNs: String(r.update_time_ns ?? "0").trim(),
      createTime: Number(r.create_time ?? 0),
    }));
  } catch {
    // Table may not exist yet on older LarkAgentX databases
    return [];
  } finally {
    db.close();
  }
}

export interface ActiveMessageReaction {
  userId: string;
  userName: string;
  reactionType: string;
  createTime: number;
}

export function readActiveReactionsForMessages(
  dbPath: string,
  msgIds: string[],
): Map<string, ActiveMessageReaction[]> {
  const result = new Map<string, ActiveMessageReaction[]>();
  const unique = [...new Set(msgIds.map((s) => s.trim()).filter(Boolean))];
  if (unique.length === 0 || !existsSync(dbPath)) return result;

  const db = openReadOnly(dbPath);
  try {
    const placeholders = unique.map(() => "?").join(",");
    const rows = db
      .prepare(
        `SELECT id, msg_id, user_id, reaction_type, is_cancelled, create_time
         FROM reaction_events
         WHERE msg_id IN (${placeholders})
         ORDER BY id ASC`,
      )
      .all(...unique) as Array<Record<string, unknown>>;
    if (rows.length === 0) return result;

    const byMsg = new Map<string, Map<string, ActiveMessageReaction>>();
    const allUserIds = new Set<string>();

    for (const r of rows) {
      const msgId = String(r.msg_id ?? "").trim();
      const userId = String(r.user_id ?? "").trim();
      const reactionType = String(r.reaction_type ?? "").trim();
      if (!msgId || !reactionType) continue;
      const isCancelled = Number(r.is_cancelled ?? 0) !== 0;
      const createTime = Number(r.create_time ?? 0);

      let activeMap = byMsg.get(msgId);
      if (!activeMap) {
        activeMap = new Map();
        byMsg.set(msgId, activeMap);
      }
      const key = `${userId}::${reactionType.toLowerCase()}`;
      if (isCancelled) {
        activeMap.delete(key);
      } else {
        activeMap.set(key, {
          userId,
          userName: "",
          reactionType,
          createTime,
        });
        if (userId) allUserIds.add(userId);
      }
    }

    const userNames = new Map<string, string>();
    if (allUserIds.size > 0) {
      const uList = [...allUserIds];
      const uPlaceholders = uList.map(() => "?").join(",");
      try {
        const nameRows = db
          .prepare(
            `SELECT sender_id, sender_name FROM messages
             WHERE sender_id IN (${uPlaceholders})
               AND sender_name != '' AND sender_name != '我'
             GROUP BY sender_id`,
          )
          .all(...uList) as Array<{ sender_id?: string; sender_name?: string }>;
        for (const nr of nameRows) {
          const sid = String(nr.sender_id ?? "").trim();
          const sname = String(nr.sender_name ?? "").trim();
          if (sid && sname) userNames.set(sid, sname);
        }
      } catch {
        // ignore name lookup failure
      }
    }

    for (const [msgId, activeMap] of byMsg.entries()) {
      if (activeMap.size === 0) continue;
      const list: ActiveMessageReaction[] = [];
      for (const item of activeMap.values()) {
        list.push({
          ...item,
          userName: userNames.get(item.userId) || "",
        });
      }
      list.sort((a, b) => a.createTime - b.createTime);
      result.set(msgId, list);
    }

    return result;
  } catch {
    // Table may not exist yet on older LarkAgentX databases
    return result;
  } finally {
    db.close();
  }
}

export function readRawMessageById(
  dbPath: string,
  msgId: string,
  myUserId = "",
  myNames: Set<string> = new Set(),
): RawLarkMessage | null {
  const trimmed = msgId.trim();
  if (!existsSync(dbPath) || !trimmed) return null;
  const db = openReadOnly(dbPath);
  try {
    const r = db
      .prepare(
        `SELECT m.id, m.msg_id, m.chat_id,
                COALESCE(NULLIF(m.chat_name, ''), c.name, '') AS chat_name,
                COALESCE(NULLIF(m.chat_type, 0), c.chat_type, 0) AS chat_type,
                m.scope, m.anchor, m.root_id, m.parent_id,
                m.sender_id, m.sender_name, m.msg_type, m.msg_type_name,
                m.content, m.content_data, m.position, m.create_time, m.direction
         FROM messages m
         LEFT JOIN chats c ON c.chat_id = m.chat_id
         WHERE m.msg_id = ?
         ORDER BY m.position DESC, m.id DESC
         LIMIT 1`,
      )
      .get(trimmed) as Record<string, unknown> | undefined;
    if (!r) return null;

    const chatId = String(r.chat_id ?? "");
    const chatTypeNum = Number(r.chat_type ?? 0);
    const scope = String(r.scope ?? "chat");
    const rootId = String(r.root_id ?? "");
    let chatType: ChatType = CHAT_TYPE_MAP[chatTypeNum] ?? "unknown";
    if (
      chatType === "group" &&
      ((scope === "topic" && !rootId) || queryTopicGroupChatIdsInDb(db, [chatId]).has(chatId))
    ) {
      chatType = "topic_group";
    }
    const rawContent = String(r.content ?? "");
    const contentData = String(r.content_data ?? "");
    const msgType = Number(r.msg_type ?? 0);
    const content = formatStoredMessageContent(rawContent, contentData, msgType).content;
    const mention = detectAtMention(content, contentData, myNames, myUserId);
    const mentionsOthers = mention.hasMentionMeta && !mention.atMeDirect && !mention.atAll;

    const position = Number(r.position ?? 0);
    const anchor = resolveEffectiveAnchor({
      chatType,
      anchor: String(r.anchor ?? ""),
      rootId,
      position,
    });

    return {
      id: Number(r.id ?? 0),
      msgId: String(r.msg_id ?? ""),
      chatId,
      chatName: String(r.chat_name ?? ""),
      chatTypeNum,
      chatType,
      scope,
      anchor,
      rootId,
      parentId: String(r.parent_id ?? ""),
      senderId: String(r.sender_id ?? ""),
      senderName: String(r.sender_name ?? ""),
      msgType,
      msgTypeName: String(r.msg_type_name ?? ""),
      content,
      contentData,
      position,
      createTime: Number(r.create_time ?? 0),
      direction: String(r.direction ?? "in"),
      atMe: mention.atMeDirect || mention.atAll,
      atMeDirect: mention.atMeDirect,
      atAll: mention.atAll,
      mentionsOthers,
    };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export interface SurroundingMessageItem {
  msgId: string;
  senderId: string;
  senderName: string;
  direction: string;
  content: string;
  createTime: number;
  relation: "before" | "after";
}

export function readSurroundingMessages(
  dbPath: string,
  chatId: string,
  anchor: string,
  targetMsgId: string,
  beforeCount = 5,
  afterCount = 5,
): SurroundingMessageItem[] {
  const cid = chatId.trim();
  const mid = targetMsgId.trim();
  if (!existsSync(dbPath) || !cid || !mid) return [];

  const db = openReadOnly(dbPath);
  try {
    const targetRow = db
      .prepare(
        `SELECT id, create_time, position
         FROM messages
         WHERE chat_id = ? AND msg_id = ?
         ORDER BY position DESC, id DESC
         LIMIT 1`,
      )
      .get(cid, mid) as { id?: number; create_time?: number; position?: number } | undefined;
    if (!targetRow) return [];

    const targetId = Number(targetRow.id ?? 0);
    const targetTime = Number(targetRow.create_time ?? 0);
    const targetPos = Number(targetRow.position ?? 0);
    const anchorTrimmed = anchor.trim();
    const anchorClause = anchorTrimmed ? "AND (anchor = ? OR root_id = ? OR msg_id = ?)" : "";
    const anchorArgs = anchorTrimmed ? [anchorTrimmed, anchorTrimmed, anchorTrimmed] : [];

    // Prefer position when available; fall back to (create_time, id)
    const beforeSql =
      targetPos > 0
        ? `SELECT msg_id, sender_id, sender_name, direction, content, create_time
           FROM messages
           WHERE chat_id = ? ${anchorClause}
             AND msg_id != ?
             AND COALESCE(msg_type, 0) != 6
             AND (position > 0 AND position < ? OR (position = 0 AND (create_time < ? OR (create_time = ? AND id < ?))))
           ORDER BY create_time DESC, position DESC, id DESC
           LIMIT ?`
        : `SELECT msg_id, sender_id, sender_name, direction, content, create_time
           FROM messages
           WHERE chat_id = ? ${anchorClause}
             AND msg_id != ?
             AND COALESCE(msg_type, 0) != 6
             AND (create_time < ? OR (create_time = ? AND id < ?))
           ORDER BY create_time DESC, id DESC
           LIMIT ?`;

    const afterSql =
      targetPos > 0
        ? `SELECT msg_id, sender_id, sender_name, direction, content, create_time
           FROM messages
           WHERE chat_id = ? ${anchorClause}
             AND msg_id != ?
             AND COALESCE(msg_type, 0) != 6
             AND (position > ? OR (position = 0 AND (create_time > ? OR (create_time = ? AND id > ?))))
           ORDER BY create_time ASC, position ASC, id ASC
           LIMIT ?`
        : `SELECT msg_id, sender_id, sender_name, direction, content, create_time
           FROM messages
           WHERE chat_id = ? ${anchorClause}
             AND msg_id != ?
             AND COALESCE(msg_type, 0) != 6
             AND (create_time > ? OR (create_time = ? AND id > ?))
           ORDER BY create_time ASC, id ASC
           LIMIT ?`;

    const beforeRows =
      beforeCount > 0
        ? ((targetPos > 0
            ? db
                .prepare(beforeSql)
                .all(cid, ...anchorArgs, mid, targetPos, targetTime, targetTime, targetId, beforeCount)
            : db
                .prepare(beforeSql)
                .all(cid, ...anchorArgs, mid, targetTime, targetTime, targetId, beforeCount)) as Array<
            Record<string, unknown>
          >)
        : [];
    const afterRows =
      afterCount > 0
        ? ((targetPos > 0
            ? db
                .prepare(afterSql)
                .all(cid, ...anchorArgs, mid, targetPos, targetTime, targetTime, targetId, afterCount)
            : db
                .prepare(afterSql)
                .all(cid, ...anchorArgs, mid, targetTime, targetTime, targetId, afterCount)) as Array<
            Record<string, unknown>
          >)
        : [];

    const toItem = (r: Record<string, unknown>, relation: "before" | "after"): SurroundingMessageItem => ({
      msgId: String(r.msg_id ?? ""),
      senderId: String(r.sender_id ?? ""),
      senderName: String(r.sender_name ?? ""),
      direction: String(r.direction ?? "in"),
      content: String(r.content ?? ""),
      createTime: Number(r.create_time ?? 0),
      relation,
    });

    return [
      ...beforeRows.reverse().map((r) => toItem(r, "before")),
      ...afterRows.map((r) => toItem(r, "after")),
    ];
  } catch {
    return [];
  } finally {
    db.close();
  }
}
