import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { ChatType, IncomingMessage, LarkInboxSettings } from "../shared/contracts";
import type { PreRouterProjectCandidate } from "./project-context";

export type PreRouterAction =
  | "ignore"
  | "cancel_inflight_and_ignore"
  | "route_default"
  | "route_to_agent"
  | "route_to_project";

export type PreRouterConfidence = "high" | "medium" | "low";

export interface PreRouterCandidateSession {
  agentId: string;
  kind:
    | "default_chat"
    | "outbound_inquiry"
    | "active_workspace"
    | "recent_chat_session"
    | "promoted_session";
  title: string;
  summary: string;
  lastActiveAgeLabel?: string;
  lastUserMessage?: string;
  recentFeishuContacts?: string[];
  recentFeishuTopics?: string[];
  sameChatAffinity?: {
    totalInteractions: number;
    outboundCount: number;
    replyCount: number;
    routedCount: number;
    ageLabel: string;
    isMostRecent: boolean;
    isMostFrequent: boolean;
    promotedFromThisChat?: boolean;
    inquiryStatus?: "active" | "silent";
    recentTopics?: string[];
  };
}

export interface PreRouterContextMessage {
  msgId?: string;
  anchor?: string;
  parentId?: string;
  quotedMessage?: {
    msgId: string;
    senderName: string;
    direction?: "in" | "out";
    content: string;
  };
  senderName: string;
  direction: "in" | "out";
  content: string;
  createTime: number;
  isAgentSent?: boolean;
}

export interface PreRouterQuotedMessage {
  msgId: string;
  senderName: string;
  content: string;
  direction?: "in" | "out";
  isAgentSent?: boolean;
}

export interface PreRouterInput {
  mode?: "triage" | "route_only";
  chatId: string;
  chatName: string;
  chatType: ChatType;
  anchor: string;
  followUpReason: string | null;
  incomingMessages: IncomingMessage[];
  quotedMessages?: PreRouterQuotedMessage[];
  recentTimeline: PreRouterContextMessage[];
  chatHistoryBrief?: string;
  inflightDraft: {
    draftId: string;
    status: "processing" | "pending";
    agentId: string;
    summary: string;
  } | null;
  candidates: PreRouterCandidateSession[];
  projectCandidates?: PreRouterProjectCandidate[];
}

export interface PreRouterToolHandlers {
  readMoreMessages?: (args: { limit?: number; beforeCreateTime?: number }) => Promise<string> | string;
  readMessageById?: (args: { msgId: string }) => Promise<string> | string;
  listActiveSessions?: (args: { query?: string }) => Promise<{ text: string; agentIds?: string[] }> | { text: string; agentIds?: string[] };
  readSessionBrief?: (args: { agentId: string }) => Promise<string> | string;
}

export interface PreRouterUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export interface PreRouterDecision {
  ok: boolean;
  action: PreRouterAction;
  targetAgentId: string | null;
  targetCwd?: string | null;
  confidence: PreRouterConfidence;
  reason: string;
  usage: PreRouterUsage;
  toolCalls: number;
  latencyMs: number;
  error?: string;
}

export interface PreRouterUsageRecord {
  ts: number;
  chatId: string;
  chatName: string;
  model: string;
  mode: "shadow" | "active";
  action: PreRouterAction;
  confidence: PreRouterConfidence;
  targetAgentId: string | null;
  targetCwd?: string | null;
  applied: boolean;
  reason: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  toolCalls?: number;
  latencyMs: number;
}

const MAX_PRE_ROUTER_TOOL_ROUNDS = 3;
const MAX_TOOL_OUTPUT_CHARS = 2400;
const OWNER_RECENT_ACTIVE_WINDOW_SEC = 300;
const MAX_SINGLE_ROUND_TIMEOUT_MS = 15_000;

const PURE_ACK_PHRASES = new Set([
  "好",
  "好的",
  "好哒",
  "好滴",
  "好嘞",
  "好咧",
  "好的呢",
  "好呀",
  "好啊",
  "好吧",
  "好嘞收到",
  "好的收到",
  "收到",
  "收到啦",
  "收到谢谢",
  "收到了",
  "谢谢",
  "谢谢啦",
  "多谢",
  "感谢",
  "感谢感谢",
  "辛苦",
  "辛苦了",
  "辛苦啦",
  "ok",
  "okay",
  "okk",
  "okkk",
  "thx",
  "thanks",
  "ty",
  "nice",
  "cool",
  "roger",
  "gotit",
  "嗯",
  "嗯嗯",
  "嗯呢",
  "嗯啊",
  "哦",
  "哦哦",
  "行",
  "行的",
  "行吧",
  "可以",
  "可以的",
  "没问题",
  "没毛病",
  "懂了",
  "明白",
  "明白了",
  "了解",
  "了解了",
  "知道",
  "知道了",
  "高效",
  "牛",
  "牛逼",
  "牛啊",
  "牛的",
  "赞",
  "点赞",
  "棒",
  "太棒了",
  "厉害",
  "是这样的",
  "是的",
  "对",
  "对的",
  "没错",
  "确实",
  "妥",
  "妥的",
  "妥妥的",
  "明白啦",
  "好的明白",
  "了解谢谢",
  "1",
  "+1",
]);

function normalizeTimestampToSeconds(ts: number): number {
  if (!Number.isFinite(ts) || ts <= 0) return 0;
  return ts > 10_000_000_000 ? Math.floor(ts / 1000) : Math.floor(ts);
}

/**
 * Returns how many seconds ago the owner last sent a message in this chat before
 * the current incoming batch, if within `windowSeconds` (default 300s).
 */
export function getOwnerRecentReplyGapSeconds(
  input: Pick<PreRouterInput, "recentTimeline" | "incomingMessages">,
  windowSeconds = OWNER_RECENT_ACTIVE_WINDOW_SEC,
): number | null {
  let lastOwnerSec = 0;
  for (const m of input.recentTimeline) {
    if (m.direction !== "out" || m.isAgentSent) continue;
    const sec = normalizeTimestampToSeconds(m.createTime);
    if (sec > lastOwnerSec) lastOwnerSec = sec;
  }
  if (lastOwnerSec <= 0) return null;

  let incomingRefSec = 0;
  for (const m of input.incomingMessages) {
    const sec = normalizeTimestampToSeconds(m.timestamp);
    if (sec > 0 && (incomingRefSec === 0 || sec < incomingRefSec)) {
      incomingRefSec = sec;
    }
  }
  if (incomingRefSec <= 0) {
    incomingRefSec = Math.floor(Date.now() / 1000);
  }
  const gap = incomingRefSec - lastOwnerSec;
  if (gap >= 0 && gap <= windowSeconds) {
    return gap;
  }
  return null;
}

export function isOwnerActiveRecently(
  input: Pick<PreRouterInput, "recentTimeline" | "incomingMessages">,
  windowSeconds = OWNER_RECENT_ACTIVE_WINDOW_SEC,
): boolean {
  return getOwnerRecentReplyGapSeconds(input, windowSeconds) !== null;
}

export function hasIncomingMediaLinkOrQuestion(messages: IncomingMessage[]): boolean {
  return messages.some((m) => {
    const text = (m.content || "").trim();
    if (!text) return false;
    if (/[?？]/.test(text)) return true;
    if (/https?:\/\//i.test(text)) return true;
    if (/\[(图片|文件|视频|语音|卡片|转发|合并转发)\]|imageKey=|fileKey=/i.test(text)) {
      return true;
    }
    return false;
  });
}

export function isPureAckOrChatterText(raw: string): boolean {
  const text = (raw || "").trim();
  if (!text) return false;
  if (/[?？]/.test(text)) return false;
  if (/https?:\/\//i.test(text)) return false;
  if (/\[(图片|文件|富文本|视频|语音|卡片|转发|合并转发|表情包)\]|imageKey=|fileKey=/i.test(text)) {
    return false;
  }

  // Strip whitespace, punctuation, and emoji/pictographs
  const stripped = text
    .toLowerCase()
    .replace(/[\s~`!！,，.。、;；:：'"“”‘’()（）【】[\]{}<>《》\-—_…·/\\|@#$%^&*]+/g, "")
    .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, "");

  // Pure emoji / punctuation message
  if (!stripped) return true;
  if (stripped.length > 16) return false;
  if (PURE_ACK_PHRASES.has(stripped)) return true;
  // Pure repeated laugh/ack chars like "哈哈哈", "嗯嗯嗯", "666", "哦哦哦"
  if (/^(哈+|嗯+|哦+|呵+|嘻+|6+|ok+|赞+)$/i.test(stripped)) return true;
  return false;
}

/**
 * Zero-latency deterministic guard executed before calling the pre-router LLM.
 * Only intercepts strictly safe pure-ack / pure-emoji short messages when there
 * is no inflight draft, no quoted message, and no direct @me mention.
 */
export function evaluateFastPreRouterRule(input: PreRouterInput): PreRouterDecision | null {
  if (input.inflightDraft) return null;
  if (input.quotedMessages && input.quotedMessages.length > 0) return null;
  if (input.incomingMessages.length === 0 || input.incomingMessages.length > 2) return null;
  if (input.incomingMessages.some((m) => m.atMe)) return null;

  const allPureAck = input.incomingMessages.every((m) => isPureAckOrChatterText(m.content));
  if (!allPureAck) return null;

  return {
    ok: true,
    action: "ignore",
    targetAgentId: null,
    confidence: "high",
    reason: "规则直拦：纯收尾/附和短消息",
    usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
    toolCalls: 0,
    latencyMs: 0,
  };
}

export function appendRouterUsageRecord(logPath: string, record: PreRouterUsageRecord): void {
  if (!logPath) return;
  try {
    mkdirSync(path.dirname(logPath), { recursive: true });
    appendFileSync(logPath, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    // non-fatal telemetry write
  }
}

export function isInjectedFeishuRelayTurn(rawText: string): boolean {
  const text = (rawText || "").trim();
  if (!text) return false;
  if (/<(?:feishu_messages|feishu_inquiry_replies|original_inquiry)\b/i.test(text)) {
    return true;
  }
  if (/^(?:收到一条新的飞书消息|收到同一个飞书会话|你之前通过飞书向「)/.test(text)) {
    return true;
  }
  return false;
}

export function extractOwnerUserMessageSummary(
  entries: ReadonlyArray<{ item?: { type?: string; text?: string } }>,
  options: { maxSnippets?: number; perSnippetChars?: number; maxTotalChars?: number } = {},
): string {
  const maxSnippets = options.maxSnippets ?? 3;
  const perSnippetChars = options.perSnippetChars ?? 70;
  const maxTotalChars = options.maxTotalChars ?? 180;
  const snippets: string[] = [];
  for (let i = entries.length - 1; i >= 0 && snippets.length < maxSnippets; i -= 1) {
    const item = entries[i]?.item;
    if (item?.type !== "user_message") continue;
    const raw = (item.text ?? "").trim();
    if (!raw || isInjectedFeishuRelayTurn(raw)) continue;
    const cleaned = raw.replace(/\s+/g, " ").trim();
    if (!cleaned) continue;
    const snip = cleaned.slice(0, perSnippetChars);
    if (!snippets.some((s) => s === snip)) {
      snippets.push(snip);
    }
  }
  return snippets.join(" / ").slice(0, maxTotalChars);
}

function truncateText(text: string, maxLen: number): string {
  const cleaned = (text || "").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen)}…`;
}

interface OpenAiToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

function buildAvailableToolDefinitions(handlers?: PreRouterToolHandlers): OpenAiToolDefinition[] {
  if (!handlers) return [];
  const defs: OpenAiToolDefinition[] = [];
  if (handlers.readMoreMessages) {
    defs.push({
      type: "function",
      function: {
        name: "read_more_messages",
        description:
          "在当前群/私聊上下文不足以判断前因后果时，按需拉取更早的聊天记录（只读，最多 25 条）。",
        parameters: {
          type: "object",
          properties: {
            limit: { type: "integer", description: "拉取条数，默认 15，最大 25" },
            beforeCreateTime: {
              type: "integer",
              description: "可选，Unix 秒级时间戳，拉取早于该时间的消息",
            },
          },
        },
      },
    });
  }
  if (handlers.readMessageById) {
    defs.push({
      type: "function",
      function: {
        name: "read_message_by_id",
        description: "按 msgId 查询某条特定消息原文（如被引用的历史消息）。",
        parameters: {
          type: "object",
          properties: {
            msgId: { type: "string", description: "飞书消息 msg_id" },
          },
          required: ["msgId"],
        },
      },
    });
  }
  if (handlers.listActiveSessions) {
    defs.push({
      type: "function",
      function: {
        name: "list_active_sessions",
        description:
          "按关键词查询当前活跃的前台工作会话与跨会话主动提问，确认这条飞书消息是否应路由到某个特定工作会话。",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "可选关键词（项目名/需求名/人名）" },
          },
        },
      },
    });
  }
  if (handlers.readSessionBrief) {
    defs.push({
      type: "function",
      function: {
        name: "read_session_brief",
        description: "读取指定候选 agentId 的近期对话简报，确认它正在处理的具体事项是否与本条飞书消息匹配。",
        parameters: {
          type: "object",
          properties: {
            agentId: { type: "string", description: "候选会话的 agentId" },
          },
          required: ["agentId"],
        },
      },
    });
  }
  return defs;
}

type ChatMessage =
  | { role: "system" | "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    }
  | { role: "tool"; tool_call_id: string; content: string };

export function buildPreRouterMessages(
  input: PreRouterInput,
  hasTools = false,
): Array<{ role: "system" | "user"; content: string }> {
  const isRouteOnly = input.mode === "route_only";
  const toolHint = hasTools
    ? `\n- **按需使用只读工具**：如果已有信息已足够明确，请直接输出最终 JSON，不要多余调用工具；如果前文不全或有多个候选会话疑似相关，可主动调用 \`read_session_brief\` / \`list_active_sessions\`（多关键词用空格分隔）核实（最多 1～2 次），再输出最终 JSON。`
    : "";

  const system = isRouteOnly
    ? `你是飞书主人主动指令（/ai 或表情触发）的精准路由器。主人明确召唤了 AI 执行任务，**绝不允许忽略或取消**，你只负责选择最合适的执行目标：
1. \`route_to_agent\`：如果候选前台工作会话里有明确正在处理该需求/代码/页面、或其「最近用户指令 / 关联飞书沟通人 / 近期话题」与当前聊天上下文（含提到的同事名、文档或功能点）高度对应的会话，**优先选该前台会话**（\`targetAgentId\` 必须严格取自候选列表或工具返回）。
2. \`route_to_project\`：如果没有现成匹配的前台会话，但明确属于「可选 Paseo 项目目录」中的某个具体项目，选对应项目目录（\`targetCwd\` 必须严格取自项目列表）。
3. \`route_default\`：如果不确定、跨多个无关项目或属于纯通用问答，回落默认路由。

重要防误判原则：
- **先核对具体业务线索与活跃度，不要只看单个词望文生义**：务必综合比对每个候选会话的「会话活跃度（几分钟/几小时前 vs 几天前）」「最近用户指令」「关联飞书沟通人」「近期话题」以及每个项目的「活跃度」「绑定群」「活跃会话」。
  - 如果同一项目或同一联系人下存在多个候选会话（例如一个标题带对方人名但已 1～2 天未活跃的老会话，和同项目下刚刚几分钟/几小时前还在改代码的活跃会话），**优先选择更活跃、正在推进当前任务的会话**，不要被已冷掉的老会话标题关键词带偏。
  - 如果聊天里提到具体同事（如“李丹跟我说了”）或页面细节，某个近期高活跃前台会话的「最近用户指令」或「关联飞书」正好对上，应优先路由到该会话，**不要因为顺带提到某个通用产品词（如“世界书”）就盲目跳去一个标着「最近活跃=无活跃会话」的冷门项目新建会话**。
- 拿不准时，优先调用 \`read_session_brief\` 查看最可疑的 1～2 个前台会话再做决定。${toolHint}

当你得出最终结论时，必须只输出一个合法 JSON 对象，不要包含 Markdown 代码块或任何多余文字，格式如下：
{"action":"route_to_agent|route_to_project|route_default","targetAgentId":null,"targetCwd":null,"confidence":"high|medium|low","reason":"不超过30字的中文理由"}`
    : `你是飞书消息前置路由与筛选器（Pre-Router）。你只负责快速判断：
1. 这批新消息是否需要唤醒昂贵的主 AI 助手来查资料/起草回复；
2. 如果当前已有后台助手正在处理（inflight），新消息是否表明**该诉求已彻底不需要回复**（仅限对方撤回/说「没事了/已解决/不用看啦」、主人已在最新消息之后亲自回复、或群里他人已完整答完），从而取消正在跑的后台助手；
3. 如果需要回复，应该交给默认飞书助手（route_default），还是准确路由到候选列表中的某个特定前台工作会话（route_to_agent）。

严格遵守以下判断原则：
- **宁可放行（route_default / route_to_agent），不要误杀重要私聊或直接 @主人的实质问题**（如报错排查、贴链接/截图/文件求查、询问需求进度/排期/方案结论、确认是否开发某范围等）。
- **严禁误杀同一需求的补充说明**：如果当前已有进行中草稿（\`inflightDraft\`），而本次新消息是对方对**同一需求的补充细节、截图、文档链接、规则说明或追问**，**绝对禁止**选 \`cancel_inflight_and_ignore\` 或 \`ignore\`！必须放行（\`route_default\` 或 \`route_to_agent\`），让助手把补充内容合并刷新到草稿里。只有对方明确取消诉求（「没事了/解决了/不用了」）、主人已亲自回复、或群里他人已完整答完时，才可选 \`cancel_inflight_and_ignore\`。
- **主人已亲自回复**：仔细核对「最近上下文（按时间顺序）」的时间戳、话题与发送者。如果「我(主人)」在本次待判定新消息之后已经针对同一问题/同一话题亲自回复过，应直接选 \`ignore\`（已有 inflight 时选 \`cancel_inflight_and_ignore\`）且 \`confidence: "high"\`。
- **实时私聊与闲聊避让**：如果「主人活跃状态」显示主人近几分钟内正亲自在此会话中实时对话（注意区分「我(主人)」手动发言与「我(AI代发)」），且对话已切入与具体业务/代码排查无关的日常闲聊、吐槽、聊 AI 模型/工具或情绪评价（**包括主人手动开启的闲聊话题下对方顺口接话或随口反问**，例如“你用的啥模型”“我们用的 aiden 6.1”“验收累死”“变相降薪”等），应选 \`ignore\` 且 \`confidence: "high"\`，不要打断主人亲自聊天，也**绝对不要把聊 AI 工具/模型版本号的闲聊误当成业务问题补充回流给代码会话**；只有当新消息切回具体的业务排查/需求/页面 bug（如发业务截图/录屏/文档链接、询问具体页面功能/接口状态、或提出新的修改/排查诉求）时，才放行或路由到对应业务会话。
- **对方答复主人提问**：如果「最近上下文」显示是主人刚才主动向对方提问，而本次新消息只是对方给出的答复或确认，且没有反向向主人提问或指派新待办，**同时也不需要回流给某个前台工作会话继续推进**，才选 \`ignore\` 且 \`confidence: "high"\`。注意：如果该回复明显对应「与当前会话近期互动过的前台工作会话」正在等待的结论/验收反馈/排查结果，应选 \`route_to_agent\` 回流给该会话，不要直接忽略！
- **对方 AI 助手的过渡态占位回执**：当新消息仅是对方 AI 分身/助手发出的自动受理、分拣或排队中占位提示（例如「收到，正在分拣…」「正在帮您排查/转交，稍等…」「已收到，正在处理中」等，常带「Powered by AI / AI 自动回复 / 助手自动回复」等署名，且不包含任何实质结论、排查结果、追问或新待办），应直接选 \`ignore\` 且 \`confidence: "high"\`，**不要唤醒或路由到任何前台工作会话**，等对方后续发来正式回复再处理。
- **纯收尾与群内无关消息**：纯寒暄收尾（如“好的”“收到”“谢谢”“ok”“👌”“嗯嗯”“高效”“是这样的”）、纯表情/点赞、群里别人在互聊与主人无关、或群里其他人已经完整解答完毕时，选 \`ignore\`（已有 inflight 时选 \`cancel_inflight_and_ignore\`）且 \`confidence: "high"\`。
- **多会话精准路由（\`route_to_agent\`）**：
  - 重点参考「与当前飞书会话近期互动过的前台工作会话」（标有【最近一次互动】、【近期互动最多】、互动次数、追踪状态及近期沟通话题）以及「其他活跃前台工作会话索引」中的「会话活跃度」「最近用户指令」「关联飞书」线索；同一项目/同一联系人有多个会话时，**优先近期高活跃会话**（刚活跃几分钟/几小时的远优先于数小时/1～2 天未动的老会话）。
  - **严禁仅凭标题关键词望文生义**：如果当前飞书会话已有刚互动过或近期高活跃的候选会话，而你通过 \`list_active_sessions\` 搜到了另一个数小时未活跃的老会话疑似标题撞词（例如都带“自动检查”“可见”等通用词），**绝对不要直接选中老会话**，必须先调用 \`read_session_brief\` 对比核实两个会话的真实上下文后再做决定。
  - 同一联系人/群可能与主人多个不同前台会话沟通过不同事项：请结合本次消息内容、最近上下文与各候选会话的标题/近期话题/最近用户指令综合判断（若有 2 个以上会话疑似相关或拿不准，优先调用 \`read_session_brief\` 核实），命中具体正在推进的任务时选 \`route_to_agent\`，且 \`targetAgentId\` 必须严格取自候选列表（或工具返回）的 \`agentId\`。
  - 若消息明显属于一个全新且与所有前台工作会话无关的话题，再选 \`route_default\`。
- 若不确定，返回 \`route_default\` 且 \`confidence: "low"\` 或 \`"medium"\`。${toolHint}

当你得出最终结论时，必须只输出一个合法 JSON 对象，不要包含 Markdown 代码块或任何多余文字，格式如下：
{"action":"ignore|cancel_inflight_and_ignore|route_default|route_to_agent","targetAgentId":null,"confidence":"high|medium|low","reason":"不超过30字的中文理由"}`;

  const lines: string[] = [];
  lines.push(
    `会话: ${input.chatName || input.chatId} (chatId=${input.chatId}, type=${input.chatType}${input.anchor ? `, anchor=${input.anchor}` : ""})`,
  );
  if (input.followUpReason) {
    lines.push(`触发原因: 群聊续聊 (${input.followUpReason}，未直接 @主人)`);
  }

  const ownerGapSec = getOwnerRecentReplyGapSeconds(input);
  if (ownerGapSec !== null) {
    lines.push(`主人活跃状态: 主人于 ${ownerGapSec} 秒前刚亲自在此会话发言（实时对话中）`);
  }

  if (input.chatHistoryBrief?.trim()) {
    lines.push(`当前会话近期主题摘要: ${truncateText(input.chatHistoryBrief, 220)}`);
  }

  if (input.inflightDraft) {
    lines.push(
      `当前进行中草稿: status=${input.inflightDraft.status}, agentId=${input.inflightDraft.agentId || "none"}, 摘要=${truncateText(input.inflightDraft.summary, 140)}`,
    );
  }

  if (input.quotedMessages && input.quotedMessages.length > 0) {
    lines.push("\n新消息引用的原消息:");
    for (const q of input.quotedMessages) {
      const qWho =
        q.direction === "out"
          ? q.isAgentSent
            ? "我(AI代发)"
            : "我(主人)"
          : q.senderName || "对方";
      lines.push(`- [msgId=${q.msgId}] ${qWho}: ${truncateText(q.content, 240)}`);
    }
  }

  if (input.recentTimeline.length > 0) {
    lines.push("\n最近上下文（按时间顺序）:");
    for (const m of input.recentTimeline.slice(-10)) {
      const who =
        m.direction === "out"
          ? m.isAgentSent
            ? "我(AI代发)"
            : "我(主人)"
          : m.senderName || "对方";
      const meta = [
        `ts=${m.createTime}`,
        ...(m.msgId ? [`msgId=${m.msgId}`] : []),
        ...(m.anchor ? [`anchor=${m.anchor}`] : []),
      ].join(" ");
      const quoteTag = m.quotedMessage
        ? ` [引用 msgId=${m.quotedMessage.msgId} ${m.quotedMessage.direction === "out" ? "我" : m.quotedMessage.senderName || "对方"}: 「${truncateText(m.quotedMessage.content, 100)}」]`
        : m.parentId
          ? ` [引用 msgId=${m.parentId}]`
          : "";
      lines.push(`- [${meta}]${quoteTag} ${who}: ${truncateText(m.content, 200)}`);
    }
  }

  lines.push("\n本次待判定新消息:");
  for (const m of input.incomingMessages) {
    lines.push(
      `- [msgId=${m.msgId}] ${m.senderName || m.senderId}${m.atMe ? " [@我]" : ""}: ${truncateText(m.content, 280)}`,
    );
  }

  if (input.candidates.length > 0) {
    const affinityCandidates = input.candidates.filter((c) => Boolean(c.sameChatAffinity));
    const otherCandidates = input.candidates.filter((c) => !c.sameChatAffinity);

    if (affinityCandidates.length > 0) {
      lines.push(
        `\n与当前飞书会话「${input.chatName || input.chatId}」近期互动过的前台工作会话（按最近互动时间与频次综合排序；若话题延续请优先路由到匹配会话，拿不准可调用 read_session_brief 核实）:`,
      );
      for (const c of affinityCandidates.slice(0, 8)) {
        const aff = c.sameChatAffinity!;
        const tags: string[] = [];
        if (aff.isMostRecent) tags.push("最近一次互动");
        if (aff.isMostFrequent) tags.push("近期互动最多");
        if (aff.inquiryStatus === "active") tags.push("活跃追踪中");
        else if (aff.inquiryStatus === "silent") tags.push("静默追踪中");
        if (aff.promotedFromThisChat) tags.push("由本会话转前台");
        const tagText = tags.length > 0 ? `[${tags.join(" / ")}] ` : "";
        const counts = `发${aff.outboundCount}/收${aff.replyCount}${aff.routedCount > 0 ? `/路由${aff.routedCount}` : ""}`;
        const topicPart =
          aff.recentTopics && aff.recentTopics.length > 0
            ? ` | 近期话题=${truncateText(aff.recentTopics.join(" ; "), 180)}`
            : "";
        const activePart = c.lastActiveAgeLabel ? ` | 会话活跃=${c.lastActiveAgeLabel}` : "";
        const lastPromptPart = c.lastUserMessage?.trim()
          ? ` | 最近用户指令=${truncateText(c.lastUserMessage, 160)}`
          : "";
        lines.push(
          `- ${tagText}agentId=${c.agentId} | 最近互动=${aff.ageLabel}${activePart} | 近期互动=${aff.totalInteractions}次(${counts}) | title=${truncateText(c.title, 60)} | summary=${truncateText(c.summary, 100)}${lastPromptPart}${topicPart}`,
        );
      }
    }

    if (otherCandidates.length > 0) {
      lines.push(
        "\n其他活跃前台工作会话索引（按活跃度排序；可结合活跃时间、标题、最近用户指令与关联飞书判断是否对应当前事项，拿不准可调用 read_session_brief 核实）:",
      );
      for (const c of otherCandidates.slice(0, 10)) {
        const extras: string[] = [];
        if (c.lastActiveAgeLabel) {
          extras.push(`会话活跃=${c.lastActiveAgeLabel}`);
        }
        if (c.lastUserMessage?.trim()) {
          extras.push(`最近用户指令=${truncateText(c.lastUserMessage, 160)}`);
        }
        if (c.recentFeishuContacts && c.recentFeishuContacts.length > 0) {
          extras.push(`关联飞书=${truncateText(c.recentFeishuContacts.join(", "), 60)}`);
        }
        if (c.recentFeishuTopics && c.recentFeishuTopics.length > 0) {
          extras.push(`近期话题=${truncateText(c.recentFeishuTopics.join(" ; "), 110)}`);
        }
        const extraStr = extras.length > 0 ? ` | ${extras.join(" | ")}` : "";
        lines.push(
          `- agentId=${c.agentId} | kind=${c.kind} | title=${truncateText(c.title, 60)} | summary=${truncateText(c.summary, 100)}${extraStr}`,
        );
      }
    }
  }

  if (input.projectCandidates && input.projectCandidates.length > 0) {
    lines.push(
      "\n可选 Paseo 项目目录列表（当没有现成匹配的前台会话、但明确属于某个项目时可用 route_to_project）:",
    );
    for (const p of input.projectCandidates.slice(0, 14)) {
      const meta: string[] = [];
      if (p.lastActiveAgeLabel) {
        meta.push(`最近活跃=${p.lastActiveAgeLabel}`);
      } else if (p.activeSessionTitles.length === 0) {
        meta.push("最近活跃=无活跃会话");
      }
      if (p.boundChats.length > 0) {
        meta.push(`绑定群=${truncateText(p.boundChats.join(", "), 80)}`);
      }
      if (p.activeSessionTitles.length > 0) {
        meta.push(`活跃会话=${truncateText(p.activeSessionTitles.join(" / "), 90)}`);
      }
      if (p.recentContacts.length > 0) {
        meta.push(`近期联系=${truncateText(p.recentContacts.join(", "), 60)}`);
      }
      if (p.localSummary) {
        meta.push(`简介=${truncateText(p.localSummary, 90)}`);
      }
      lines.push(
        `- project=${truncateText(p.name, 45)} | cwd=${p.cwd}${meta.length > 0 ? ` | ${meta.join(" | ")}` : ""}`,
      );
    }
  }

  return [
    { role: "system", content: system },
    { role: "user", content: lines.join("\n") },
  ];
}

export function parsePreRouterJson(
  rawText: string,
  validCandidateIds: ReadonlySet<string>,
  options: { validProjectCwds?: ReadonlySet<string>; routeOnly?: boolean } = {},
): {
  ok: boolean;
  action: PreRouterAction;
  targetAgentId: string | null;
  targetCwd: string | null;
  confidence: PreRouterConfidence;
  reason: string;
} {
  const cleaned = (rawText || "").trim();
  if (!cleaned) {
    return {
      ok: false,
      action: "route_default",
      targetAgentId: null,
      targetCwd: null,
      confidence: "low",
      reason: "empty response",
    };
  }

  let jsonStr = cleaned;
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    jsonStr = fenced[1].trim();
  } else {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      jsonStr = cleaned.slice(start, end + 1);
    }
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonStr) as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      action: "route_default",
      targetAgentId: null,
      targetCwd: null,
      confidence: "low",
      reason: "invalid json",
    };
  }

  const rawAction = typeof parsed.action === "string" ? parsed.action.trim() : "";
  const validActions = new Set<PreRouterAction>([
    "ignore",
    "cancel_inflight_and_ignore",
    "route_default",
    "route_to_agent",
    "route_to_project",
  ]);
  let action: PreRouterAction = validActions.has(rawAction as PreRouterAction)
    ? (rawAction as PreRouterAction)
    : "route_default";

  if (options.routeOnly && (action === "ignore" || action === "cancel_inflight_and_ignore")) {
    action = "route_default";
  }

  const rawConf = typeof parsed.confidence === "string" ? parsed.confidence.trim().toLowerCase() : "low";
  const confidence: PreRouterConfidence =
    rawConf === "high" || rawConf === "medium" || rawConf === "low" ? rawConf : "low";

  let targetAgentId =
    typeof parsed.targetAgentId === "string" && parsed.targetAgentId.trim()
      ? parsed.targetAgentId.trim()
      : null;
  let targetCwd =
    typeof parsed.targetCwd === "string" && parsed.targetCwd.trim()
      ? parsed.targetCwd.trim().replace(/\/+$/, "") || "/"
      : null;

  if (action === "route_to_agent") {
    targetCwd = null;
    if (!targetAgentId || !validCandidateIds.has(targetAgentId)) {
      action = "route_default";
      targetAgentId = null;
    }
  } else if (action === "route_to_project") {
    targetAgentId = null;
    if (!targetCwd || !options.validProjectCwds?.has(targetCwd)) {
      action = "route_default";
      targetCwd = null;
    }
  } else {
    targetAgentId = null;
    targetCwd = null;
  }

  const reason =
    typeof parsed.reason === "string" && parsed.reason.trim()
      ? parsed.reason.trim().slice(0, 120)
      : "未提供理由";

  return { ok: true, action, targetAgentId, targetCwd, confidence, reason };
}

export function shouldApplyPreRouterDecision(
  decision: Pick<PreRouterDecision, "ok" | "action" | "confidence" | "targetAgentId" | "targetCwd">,
  options: {
    mode: "shadow" | "active";
    isGroupFollowUp: boolean;
    isOwnerActiveRecently?: boolean;
    affinityAgentIds?: ReadonlySet<string>;
    incomingHasMediaOrQuestion?: boolean;
    routeOnly?: boolean;
  },
): boolean {
  if (!decision.ok || options.mode !== "active") return false;
  if (decision.action === "route_default") return false;
  if (options.routeOnly) {
    if (decision.action === "route_to_agent") {
      return Boolean(decision.targetAgentId) && (decision.confidence === "high" || decision.confidence === "medium");
    }
    if (decision.action === "route_to_project") {
      return Boolean(decision.targetCwd) && (decision.confidence === "high" || decision.confidence === "medium");
    }
    return false;
  }
  if (decision.action === "cancel_inflight_and_ignore") {
    return decision.confidence === "high";
  }
  if (decision.action === "route_to_agent") {
    if (!decision.targetAgentId) return false;
    if (decision.confidence === "high") return true;
    return (
      decision.confidence === "medium" &&
      Boolean(options.affinityAgentIds?.has(decision.targetAgentId))
    );
  }
  if (decision.action === "route_to_project") {
    return Boolean(decision.targetCwd) && decision.confidence === "high";
  }
  if (decision.action === "ignore") {
    return (
      decision.confidence === "high" ||
      ((options.isGroupFollowUp ||
        (Boolean(options.isOwnerActiveRecently) && !options.incomingHasMediaOrQuestion)) &&
        decision.confidence === "medium")
    );
  }
  return false;
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

interface CompletionToolCall {
  id: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface CompletionResponse {
  choices?: Array<{
    finish_reason?: string;
    message?: {
      content?: string | null;
      tool_calls?: CompletionToolCall[];
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    cached_tokens?: number;
  };
}

function accumulateUsage(total: PreRouterUsage, usage?: CompletionResponse["usage"]): void {
  if (!usage) return;
  const rawPrompt = usage.prompt_tokens ?? 0;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? 0;
  total.inputTokens += Math.max(0, rawPrompt - cached);
  total.cachedInputTokens += cached;
  total.outputTokens += usage.completion_tokens ?? 0;
}

async function executeRouterTool(
  name: string,
  rawArgs: string,
  handlers: PreRouterToolHandlers | undefined,
  validCandidateIds: Set<string>,
): Promise<string> {
  if (!handlers) return "tool unavailable";
  let args: Record<string, unknown> = {};
  if (rawArgs?.trim()) {
    try {
      args = JSON.parse(rawArgs) as Record<string, unknown>;
    } catch {
      return "invalid tool arguments JSON";
    }
  }
  try {
    if (name === "read_more_messages" && handlers.readMoreMessages) {
      const limit = typeof args.limit === "number" ? Math.max(1, Math.min(25, Math.floor(args.limit))) : 15;
      const beforeCreateTime =
        typeof args.beforeCreateTime === "number" ? Math.floor(args.beforeCreateTime) : undefined;
      const res = await handlers.readMoreMessages({ limit, beforeCreateTime });
      return truncateText(res, MAX_TOOL_OUTPUT_CHARS);
    }
    if (name === "read_message_by_id" && handlers.readMessageById) {
      const msgId = typeof args.msgId === "string" ? args.msgId.trim() : "";
      if (!msgId) return "missing msgId";
      const res = await handlers.readMessageById({ msgId });
      return truncateText(res, MAX_TOOL_OUTPUT_CHARS);
    }
    if (name === "list_active_sessions" && handlers.listActiveSessions) {
      const query = typeof args.query === "string" ? args.query.trim() : undefined;
      const res = await handlers.listActiveSessions({ query });
      for (const id of res.agentIds ?? []) {
        if (id) validCandidateIds.add(id);
      }
      return truncateText(res.text, MAX_TOOL_OUTPUT_CHARS);
    }
    if (name === "read_session_brief" && handlers.readSessionBrief) {
      const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
      if (!agentId) return "missing agentId";
      const res = await handlers.readSessionBrief({ agentId });
      return truncateText(res, MAX_TOOL_OUTPUT_CHARS);
    }
    return `unknown tool: ${name}`;
  } catch (err) {
    return `tool error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

export async function runPreRouter(
  input: PreRouterInput,
  settings: Pick<
    LarkInboxSettings,
    "preRouterEndpoint" | "preRouterModel" | "preRouterApiKey" | "preRouterTimeoutMs"
  >,
  options: { fetchImpl?: FetchLike; toolHandlers?: PreRouterToolHandlers } = {},
): Promise<PreRouterDecision> {
  const startedAt = Date.now();
  const baseUrl = (settings.preRouterEndpoint || "http://127.0.0.1:3425/v1").replace(/\/+$/, "");
  const endpoint = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
  const model = (settings.preRouterModel || "deepseek-chat").trim();
  const totalTimeoutMs = Math.max(2000, Math.min(120_000, settings.preRouterTimeoutMs || 20_000));
  const fetchFn: FetchLike = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);

  const validCandidateIds = new Set(input.candidates.map((c) => c.agentId));
  const validProjectCwds = new Set(
    (input.projectCandidates ?? []).map((p) => p.cwd.trim().replace(/\/+$/, "") || "/"),
  );
  const routeOnly = input.mode === "route_only";
  let toolDefs = buildAvailableToolDefinitions(options.toolHandlers);
  let useReasoningEffort = true;
  const messages: ChatMessage[] = buildPreRouterMessages(input, toolDefs.length > 0);
  const totalUsage: PreRouterUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  let toolCallsCount = 0;

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (settings.preRouterApiKey?.trim()) {
    headers.Authorization = `Bearer ${settings.preRouterApiKey.trim()}`;
  }

  const callCompletion = async (allowTools: boolean): Promise<{ ok: boolean; status: number; rawBody: string }> => {
    const remainingMs = Math.max(1200, Math.min(MAX_SINGLE_ROUND_TIMEOUT_MS, totalTimeoutMs - (Date.now() - startedAt)));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);
    try {
      const payload: Record<string, unknown> = {
        model,
        messages,
        temperature: 0,
        max_tokens: 1024,
      };
      if (useReasoningEffort) {
        payload.reasoning_effort = "low";
      }
      if (allowTools && toolDefs.length > 0) {
        payload.tools = toolDefs;
        payload.tool_choice = "auto";
      }
      const res = await fetchFn(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const rawBody = await res.text();
      return { ok: res.ok, status: res.status, rawBody };
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    for (let round = 0; round <= MAX_PRE_ROUTER_TOOL_ROUNDS; round += 1) {
      const allowTools = toolDefs.length > 0 && round < MAX_PRE_ROUTER_TOOL_ROUNDS;
      let resp = await callCompletion(allowTools);

      // Graceful downgrade if endpoint does not support reasoning_effort or tools parameter
      if (!resp.ok && (resp.status === 400 || resp.status === 422)) {
        if (useReasoningEffort) {
          useReasoningEffort = false;
          resp = await callCompletion(allowTools);
        }
        if (!resp.ok && allowTools && (resp.status === 400 || resp.status === 422)) {
          toolDefs = [];
          resp = await callCompletion(false);
        }
      }

      if (!resp.ok) {
        return {
          ok: false,
          action: "route_default",
          targetAgentId: null,
          confidence: "low",
          reason: `HTTP ${resp.status}`,
          usage: totalUsage,
          toolCalls: toolCallsCount,
          latencyMs: Date.now() - startedAt,
          error: resp.rawBody.slice(0, 200),
        };
      }

      const data = JSON.parse(resp.rawBody) as CompletionResponse;
      accumulateUsage(totalUsage, data.usage);

      const choice = data.choices?.[0];
      const assistantMsg = choice?.message;
      const calls = assistantMsg?.tool_calls ?? [];

      if (calls.length > 0 && allowTools && options.toolHandlers) {
        messages.push({
          role: "assistant",
          content: assistantMsg?.content ?? null,
          tool_calls: calls.map((c, idx) => ({
            id: c.id || `call_${round}_${idx}`,
            type: "function",
            function: {
              name: c.function?.name || "",
              arguments: c.function?.arguments || "{}",
            },
          })),
        });

        for (let idx = 0; idx < calls.length; idx += 1) {
          const call = calls[idx];
          const callId = call.id || `call_${round}_${idx}`;
          const fnName = call.function?.name || "";
          const fnArgs = call.function?.arguments || "{}";
          toolCallsCount += 1;
          const toolResult = await executeRouterTool(fnName, fnArgs, options.toolHandlers, validCandidateIds);
          messages.push({
            role: "tool",
            tool_call_id: callId,
            content: toolResult,
          });
        }
        continue;
      }

      const content = assistantMsg?.content ?? "";
      const parsed = parsePreRouterJson(content, validCandidateIds, {
        validProjectCwds,
        routeOnly,
      });
      return {
        ...parsed,
        usage: totalUsage,
        toolCalls: toolCallsCount,
        latencyMs: Date.now() - startedAt,
      };
    }

    return {
      ok: false,
      action: "route_default",
      targetAgentId: null,
      confidence: "low",
      reason: "exceeded max tool rounds",
      usage: totalUsage,
      toolCalls: toolCallsCount,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const isAbort = err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message));
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action: "route_default",
      targetAgentId: null,
      confidence: "low",
      reason: isAbort
        ? `router timeout after ${latencyMs}ms`
        : `router request failed: ${detail.slice(0, 80)}`,
      usage: totalUsage,
      toolCalls: toolCallsCount,
      latencyMs,
      error: detail,
    };
  }
}
