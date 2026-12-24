import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { larkInboxSettings, mergeAutoAllowedGroupChatIds } from "../../shared/contracts";
import {
  buildInquiryReplyPrompt,
  LarkMessageBridge,
  matchesMessageTriggerRules,
} from "../bridge";
import {
  buildPreRouterMessages,
  hasIncomingMediaLinkOrQuestion,
  isOwnerActiveRecently,
  parsePreRouterJson,
  shouldApplyPreRouterDecision,
  type PreRouterInput,
} from "../pre-router";
import { OutboundInquiryStore } from "../inquiries";
import {
  buildProjectContextSummaries,
  countKeywordMatches,
  extractLocalProjectSummary,
  parseExplicitSelfCommandTarget,
  resolveExplicitTargetMatch,
} from "../project-context";
import {
  ChatSessionAffinityStore,
  formatRelativeAgeZh,
} from "../session-affinity";
import { GENERAL_LARK_TOOL_NAMES } from "../tools";

const tempDirs: string[] = [];

function createTempDir(prefix = "paseo-lark-affinity-"): string {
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

describe("session-chat affinity store and multi-session routing", () => {
  it("persists per-chat foreground interactions, ranks by recency + frequency, and labels most-recent vs most-frequent", () => {
    const dir = createTempDir();
    const file = path.join(dir, "affinity.json");
    let now = 1_700_000_000_000;
    const store = new ChatSessionAffinityStore(file, { now: () => now });

    // Session A interacts 4 times earlier (most frequent)
    store.recordInteraction({
      chatId: "dm_liang",
      chatName: "梁嘉成",
      agentId: "agent_plugin_migration",
      source: "outbound",
      topic: "插件迁移：自动检查页签关闭按钮",
    });
    now += 60_000;
    store.recordInteraction({
      chatId: "dm_liang",
      chatName: "梁嘉成",
      agentId: "agent_plugin_migration",
      source: "inquiry_reply",
      topic: "optional 字段需要在 ui.contributions 透传",
    });
    now += 60_000;
    store.recordInteraction({
      chatId: "dm_liang",
      chatName: "梁嘉成",
      agentId: "agent_plugin_migration",
      source: "outbound",
      topic: "前端 pinnedTabsOf 改动确认",
    });
    now += 60_000;
    store.recordInteraction({
      chatId: "dm_liang",
      chatName: "梁嘉成",
      agentId: "agent_plugin_migration",
      source: "routed",
      topic: "补充页签关闭按钮验证结果",
    });

    // 2 hours later, Session B interacts once (most recent)
    now += 2 * 60 * 60 * 1000;
    store.recordInteraction({
      chatId: "dm_liang",
      chatName: "梁嘉成",
      agentId: "agent_logic_map",
      source: "outbound",
      topic: "后端 RPC 检查取 BYTEDCLI_USER_CLOUD_JWT 方案",
    });

    // External MCP must be ignored
    assert.equal(
      store.recordInteraction({
        chatId: "dm_liang",
        chatName: "梁嘉成",
        agentId: "external-mcp",
        source: "outbound",
        topic: "ignored",
      }),
      null,
    );

    // Reload from disk and verify ranking + labels
    now += 5 * 60_000;
    const reloaded = new ChatSessionAffinityStore(file, { now: () => now });
    const ranked = reloaded.listForChat("dm_liang");
    assert.equal(ranked.length, 2);

    const logicMap = ranked.find((r) => r.agentId === "agent_logic_map")!;
    const pluginMig = ranked.find((r) => r.agentId === "agent_plugin_migration")!;
    assert.equal(logicMap.isMostRecent, true);
    assert.equal(logicMap.isMostFrequent, false);
    assert.equal(pluginMig.isMostRecent, false);
    assert.equal(pluginMig.isMostFrequent, true);
    assert.equal(pluginMig.totalInteractions, 4);
    assert.equal(pluginMig.outboundCount, 2);
    assert.equal(pluginMig.replyCount, 1);
    assert.equal(pluginMig.routedCount, 1);
    assert.equal(pluginMig.recentTopics.length, 3);
    assert.equal(formatRelativeAgeZh(logicMap.ageSec), "5分钟前");

    // Archiving removes the agent across all chats
    assert.equal(reloaded.removeAgent("agent_logic_map"), 1);
    assert.equal(reloaded.listForChat("dm_liang").length, 1);
  });

  it("renders same-chat interaction history in Pre-Router prompt and guards cancel_inflight & media/question ignore", () => {
    const input: PreRouterInput = {
      chatId: "dm_lidan",
      chatName: "李丹",
      chatType: "p2p",
      anchor: "",
      followUpReason: null,
      incomingMessages: [
        {
          msgId: "m1",
          senderId: "u_lidan",
          senderName: "李丹",
          content: "[图片] imageKey=img_123 这个你看我说明白了不？",
          timestamp: 1700000100,
          atMe: false,
        },
      ],
      recentTimeline: [
        {
          msgId: "o1",
          senderName: "我",
          direction: "out",
          content: "行 我去看看",
          createTime: 1700000040,
        },
      ],
      inflightDraft: {
        draftId: "d1",
        status: "processing",
        agentId: "bg_1",
        summary: "PC端加banner需求",
      },
      candidates: [
        {
          agentId: "fg_style_fix",
          kind: "outbound_inquiry",
          title: "设计稿走查：逐页对比与样式校验",
          summary: "cwd=/spaces/ip-incentive-style-fix (idle)",
          sameChatAffinity: {
            totalInteractions: 6,
            outboundCount: 3,
            replyCount: 3,
            routedCount: 0,
            ageLabel: "2小时前",
            isMostRecent: true,
            isMostFrequent: true,
            inquiryStatus: "silent",
            recentTopics: ["广场顶部常驻激励 Banner 和搜索框缩高 4px"],
          },
        },
        {
          agentId: "fg_other_proj",
          kind: "active_workspace",
          title: "自动检查插件 39568",
          summary: "cwd=/projects/creator-xagent (idle)",
        },
      ],
    };

    const [sys, user] = buildPreRouterMessages(input, true);
    assert.match(sys.content, /严禁误杀同一需求的补充说明/);
    assert.match(sys.content, /多会话精准路由/);
    assert.match(user.content, /与当前飞书会话「李丹」近期互动过的前台工作会话/);
    assert.match(user.content, /最近一次互动 \/ 近期互动最多 \/ 静默追踪中/);
    assert.match(user.content, /近期话题=广场顶部常驻激励 Banner/);
    assert.match(user.content, /其他活跃前台工作会话索引/);

    // Media/question detection protects active-owner medium ignore
    assert.equal(hasIncomingMediaLinkOrQuestion(input.incomingMessages), true);
    assert.equal(
      shouldApplyPreRouterDecision(
        { ok: true, action: "ignore", confidence: "medium", targetAgentId: null },
        {
          mode: "active",
          isGroupFollowUp: false,
          isOwnerActiveRecently: true,
          incomingHasMediaOrQuestion: true,
        },
      ),
      false,
    );

    // route_to_agent allows medium confidence ONLY for same-chat affinity sessions
    const affinitySet = new Set(["fg_style_fix"]);
    assert.equal(
      shouldApplyPreRouterDecision(
        { ok: true, action: "route_to_agent", confidence: "medium", targetAgentId: "fg_style_fix" },
        { mode: "active", isGroupFollowUp: false, affinityAgentIds: affinitySet },
      ),
      true,
    );
    assert.equal(
      shouldApplyPreRouterDecision(
        { ok: true, action: "route_to_agent", confidence: "medium", targetAgentId: "fg_other_proj" },
        { mode: "active", isGroupFollowUp: false, affinityAgentIds: affinitySet },
      ),
      false,
    );
    assert.equal(
      shouldApplyPreRouterDecision(
        { ok: true, action: "route_to_agent", confidence: "high", targetAgentId: "fg_other_proj" },
        { mode: "active", isGroupFollowUp: false, affinityAgentIds: affinitySet },
      ),
      true,
    );
  });

  it("allows bound foreground groups through group allowlist unless bound agent is stale", () => {
    const settings = larkInboxSettings.schema.parse({
      groupMode: "allowlist_auto",
      groupAllowChatIds: "g_allowed",
      triggerGroupAtOnly: true,
      chatWorkspaces: {
        g_bound_non_allowlist: {
          projectId: "",
          workspaceId: "",
          agentId: "fg_bound_1",
          cwd: "/work",
          label: "跟进 · Code Review",
        },
      },
    });

    const msg = {
      chatType: "topic_group" as const,
      chatId: "g_bound_non_allowlist",
      senderId: "u_colleague",
      senderName: "韩孟男",
      content: "@徐帅武 看下评审结论",
      atMe: true,
      atMeDirect: true,
      atAll: false,
    };

    // Active bound agent bypasses groupAllowChatIds
    assert.equal(matchesMessageTriggerRules(settings, msg, false, false), true);
    // Still requires @me when triggerGroupAtOnly=true
    assert.equal(
      matchesMessageTriggerRules(settings, { ...msg, atMe: false, atMeDirect: false }, false, false),
      false,
    );
    // Once bound agent is stale/archived, non-whitelisted group stops triggering
    assert.equal(
      matchesMessageTriggerRules(settings, msg, false, false, false, {
        isBoundAgentStale: (id) => id === "fg_bound_1",
      }),
      false,
    );
  });

  it("warns against premature lark_untrack_chat on transitional acks and exposes lark_upsert_draft to foreground agents", () => {
    assert.equal(GENERAL_LARK_TOOL_NAMES.has("lark_upsert_draft"), true);

    const prompt = buildInquiryReplyPrompt(
      {
        id: "inq-1",
        originAgentId: "fg-1",
        chatId: "dm-lidan",
        chatName: "李丹",
        chatType: "p2p",
        anchor: "",
        sentMsgId: "m-sent",
        questionText: "改完发到 PPE 了，帮看下",
        createdAt: 1700000000000,
        expiresAt: 1700172800000,
        replyCount: 0,
      },
      [
        {
          id: 1,
          msgId: "m-ack",
          chatId: "dm-lidan",
          chatName: "李丹",
          chatType: "p2p",
          chatTypeNum: 1,
          scope: "",
          anchor: "",
          rootId: "",
          parentId: "",
          senderId: "u-lidan",
          senderName: "李丹",
          msgType: 4,
          msgTypeName: "TEXT",
          content: "好",
          contentData: "",
          position: 1,
          createTime: 1700000100,
          direction: "in",
          atMe: false,
          atMeDirect: false,
          atAll: false,
          mentionsOthers: false,
        },
      ],
    );
    assert.match(prompt, /不要过早取消追踪/);
    assert.match(prompt, /不要调用 `lark_untrack_chat`/);
  });

  it("routes non-whitelisted affinity group @me via pre-router without leaking to default inbox", async () => {
    const dir = createTempDir("paseo-lark-aff-group-");
    const dbPath = path.join(dir, "messages.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE chats (chat_id TEXT PRIMARY KEY, name TEXT, chat_type INTEGER, updated_at TEXT);
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        msg_id TEXT, chat_id TEXT, chat_name TEXT, chat_type INTEGER,
        scope TEXT, anchor TEXT, root_id TEXT, parent_id TEXT,
        sender_id TEXT, sender_name TEXT, msg_type INTEGER, msg_type_name TEXT,
        content TEXT, content_data TEXT, position INTEGER, create_time INTEGER, direction TEXT
      );
      CREATE TABLE agent_sent (msg_id TEXT PRIMARY KEY, sent_at INTEGER);
      CREATE TABLE reaction_events (id INTEGER PRIMARY KEY AUTOINCREMENT, msg_id TEXT, user_id TEXT, reaction_type TEXT, is_cancelled INTEGER, create_time INTEGER);
    `);
    db.prepare("INSERT INTO chats VALUES (?, ?, ?, ?)").run("g_trio", "袁凯军, 徐帅武, 梁嘉成", 2, "2026-12-23");
    const nowSec = Math.floor(Date.now() / 1000);
    // Row 1 to initialize cursor
    db.prepare(
      "INSERT INTO messages (msg_id, chat_id, chat_name, chat_type, scope, anchor, root_id, parent_id, sender_id, sender_name, msg_type, msg_type_name, content, content_data, position, create_time, direction) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("m0", "g_trio", "袁凯军, 徐帅武, 梁嘉成", 2, "", "", "", "", "u1", "梁嘉成", 4, "TEXT", "init", "", 1, nowSec - 100, "in");

    const settings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      groupMode: "allowlist_auto",
      groupAllowChatIds: "g_other_allowed",
      triggerGroupAtOnly: true,
      debounceSeconds: 0,
      myDisplayNames: "徐帅武",
      includeBots: true,
    });

    const routedCalls: Array<{ agentId: string; chatId: string }> = [];
    const defaultCalls: string[] = [];
    let preRouteAction: "route_to_agent" | "route_default" = "route_to_agent";

    const bridge = new LarkMessageBridge({
      getSettings: () => settings,
      findPendingDraftId: () => null,
      hasRecentChatAffinity: (cid) => cid === "g_trio",
      preRoute: async () =>
        preRouteAction === "route_to_agent"
          ? { action: "route_to_agent", targetAgentId: "fg_xagent_1", reason: "匹配自动检查插件会话" }
          : { action: "route_default", reason: "无关新话题" },
      dispatchToSpecificAgent: async ({ agentId, chatId }) => {
        routedCalls.push({ agentId, chatId });
        return { ok: true, output: "ok" };
      },
      dispatchToChat: async ({ chatId }) => {
        defaultCalls.push(chatId);
        return { ok: true, agentId: "bg_default", output: "ok" };
      },
      onStatusChange: () => {},
    });

    // First poll initializes cursor at row 1
    await bridge.pollOnce(true);

    // Insert message 1: @徐帅武 -> preRoute selects fg_xagent_1 -> MUST route to fg_xagent_1
    db.prepare(
      "INSERT INTO messages (msg_id, chat_id, chat_name, chat_type, scope, anchor, root_id, parent_id, sender_id, sender_name, msg_type, msg_type_name, content, content_data, position, create_time, direction) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("m1", "g_trio", "袁凯军, 徐帅武, 梁嘉成", 2, "", "", "", "", "u1", "梁嘉成", 4, "TEXT", "@徐帅武 39568 权限加好了", '{"at_me":true}', 2, nowSec, "in");
    await bridge.pollOnce(true);
    assert.deepEqual(routedCalls, [{ agentId: "fg_xagent_1", chatId: "g_trio" }]);
    assert.equal(defaultCalls.length, 0);

    // Insert message 2: @徐帅武 -> preRoute selects route_default -> MUST NOT leak to default background inbox
    preRouteAction = "route_default";
    db.prepare(
      "INSERT INTO messages (msg_id, chat_id, chat_name, chat_type, scope, anchor, root_id, parent_id, sender_id, sender_name, msg_type, msg_type_name, content, content_data, position, create_time, direction) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("m2", "g_trio", "袁凯军, 徐帅武, 梁嘉成", 2, "", "", "", "", "u1", "梁嘉成", 4, "TEXT", "@徐帅武 中午吃啥", '{"at_me":true}', 3, nowSec + 1, "in");
    await bridge.pollOnce(true);
    assert.equal(routedCalls.length, 1);
    assert.equal(defaultCalls.length, 0);

    db.close();
  });

  it("auto-merges /ai-triggered groups into groupAllowChatIds while respecting explicit exclusions", () => {
    const base = larkInboxSettings.schema.parse({
      groupMode: "allowlist_auto",
      groupAllowChatIds: "g_1, g_2",
      groupExcludeChatIds: "g_blocked",
      excludeChats: "g_global_excluded",
    });

    const merged = mergeAutoAllowedGroupChatIds(base, [
      "g_2", // already present
      "g_new_ai",
      "g_blocked", // explicitly excluded
      "g_global_excluded", // globally excluded
    ]);
    assert.equal(merged.changed, true);
    assert.deepEqual(merged.addedIds, ["g_new_ai"]);
    assert.equal(merged.nextCsv, "g_1, g_2, g_new_ai");

    // Effective settings immediately pass allowlist trigger check for the newly added group
    const effective = { ...base, groupAllowChatIds: merged.nextCsv };
    assert.equal(
      matchesMessageTriggerRules(
        effective,
        {
          chatType: "group",
          chatId: "g_new_ai",
          senderId: "u_peer",
          senderName: "同事",
          content: "@徐帅武 帮看下",
          atMe: true,
          atMeDirect: true,
          atAll: false,
        },
        false,
        false,
      ),
      true,
    );

    // Re-merging after sync produces changed=false so user removal later won't re-add
    assert.equal(mergeAutoAllowedGroupChatIds(effective, ["g_new_ai"]).changed, false);
  });

  it("parses #target explicit /ai selectors, builds project business context, tokenizes search, and enforces route_only guards", () => {
    const projDir = createTempDir("paseo-proj-ctx-");
    writeFileSync(
      path.join(projDir, "meta.json"),
      JSON.stringify({
        summary: "IP 内容激励前后端样式走查",
        repos: [{ name: "baike_community" }, { name: "ip_hybrid" }],
      }),
      "utf8",
    );

    // #target parsing (must ignore pure numeric issue IDs)
    assert.deepEqual(parseExplicitSelfCommandTarget("#xagent 帮我看下这个报错"), {
      targetQuery: "xagent",
      cleanedInstruction: "帮我看下这个报错",
    });
    assert.equal(parseExplicitSelfCommandTarget("#7414717173 这个缺陷修好了吗"), null);

    // Active session ranking prefers most recently active session (ordered first in foregroundAgents)
    const matched = resolveExplicitTargetMatch(
      "激励",
      [
        { id: "fg_active_now", title: "IP激励：样式走查", cwd: projDir },
        { id: "fg_stale_2d", title: "跟进 · IP激励老会话", cwd: projDir },
      ],
      [{ name: "ip-incentive-style-fix", cwd: projDir }],
    );
    assert.deepEqual(matched, {
      kind: "agent",
      agentId: "fg_active_now",
      label: "IP激励：样式走查",
    });

    // Multi-word tokenized search
    assert.ok(countKeywordMatches("设计稿走查 ip-incentive-style-fix 去了解", "世界书 返回 去了解") > 0);
    assert.equal(countKeywordMatches("设计稿走查", "毫不相干 另一件事"), 0);

    // Local project summary + aggregated project business context
    assert.match(extractLocalProjectSummary(projDir), /IP 内容激励前后端样式走查/);
    const nowMs = 1_700_000_000_000;
    const projectCands = buildProjectContextSummaries({
      projects: [{ name: "ip-incentive-style-fix", cwd: projDir }],
      defaultWorkspaceCwd: "/home/xushuaiwu/workhub",
      chatWorkspaces: {
        g_inc: {
          projectId: "",
          workspaceId: "",
          agentId: "",
          cwd: projDir,
          label: "ip-incentive-style-fix",
        },
      },
      resolveChatName: () => "【IP生态平台】IP内容激励需求同步群",
      foregroundAgents: [
        { id: "fg_active_now", title: "设计稿走查", cwd: projDir, updatedAtMs: nowMs - 120_000 },
      ],
      agentContactsMap: new Map([["fg_active_now", ["李丹"]]]),
      formatAge: formatRelativeAgeZh,
      nowMs,
    });
    assert.equal(projectCands.length, 1);
    assert.deepEqual(projectCands[0].boundChats, ["【IP生态平台】IP内容激励需求同步群"]);
    assert.deepEqual(projectCands[0].recentContacts, ["李丹"]);
    assert.equal(projectCands[0].lastActiveAgeLabel, "2分钟前");

    // route_only prompt renders activity age, last user message, contacts, and project list
    const routeOnlyInput: PreRouterInput = {
      mode: "route_only",
      chatId: "dm_enqi",
      chatName: "郝恩琦",
      chatType: "p2p",
      anchor: "",
      followUpReason: null,
      incomingMessages: [
        {
          msgId: "m1",
          senderId: "owner",
          senderName: "徐帅武",
          content: "/ai 改下返回逻辑",
          timestamp: 1700000000,
          atMe: false,
        },
      ],
      recentTimeline: [],
      inflightDraft: null,
      candidates: [
        {
          agentId: "fg_active_now",
          kind: "active_workspace",
          title: "设计稿走查",
          summary: `cwd=${projDir} (idle)`,
          lastActiveAgeLabel: "2分钟前",
          lastUserMessage: "看下我跟恩奇的会话 把那个问题改一下",
          recentFeishuContacts: ["李丹"],
        },
      ],
      projectCandidates: projectCands,
    };
    const [sys, user] = buildPreRouterMessages(routeOnlyInput, true);
    assert.match(sys.content, /绝不允许忽略或取消/);
    assert.match(sys.content, /会话活跃度/);
    assert.match(user.content, /会话活跃=2分钟前/);
    assert.match(user.content, /最近用户指令=看下我跟恩奇的会话/);
    assert.match(user.content, /关联飞书=李丹/);
    assert.match(user.content, /可选 Paseo 项目目录列表/);
    assert.match(user.content, /绑定群=【IP生态平台】IP内容激励需求同步群/);

    // route_only clamps ignore -> route_default and validates targetCwd
    const validIds = new Set(["fg_active_now"]);
    const validCwds = new Set([projDir]);
    const clampedIgnore = parsePreRouterJson(
      '{"action":"ignore","targetAgentId":null,"targetCwd":null,"confidence":"high","reason":"no"}',
      validIds,
      { validProjectCwds: validCwds, routeOnly: true },
    );
    assert.equal(clampedIgnore.action, "route_default");

    const projHit = parsePreRouterJson(
      JSON.stringify({
        action: "route_to_project",
        targetAgentId: null,
        targetCwd: projDir,
        confidence: "medium",
        reason: "命中激励项目",
      }),
      validIds,
      { validProjectCwds: validCwds, routeOnly: true },
    );
    assert.equal(projHit.action, "route_to_project");
    assert.equal(projHit.targetCwd, projDir);
    assert.equal(
      shouldApplyPreRouterDecision(projHit, { mode: "active", isGroupFollowUp: false, routeOnly: true }),
      true,
    );
  });

  it("gates matchedInquiry through checkOwnerResponded and preRoute, distinguishes AI-sent vs manual owner turns, and blocks unrelated P2P quotes", async () => {
    // 1. OutboundInquiryStore: P2P message quoting an unrelated manual message must NOT blindly match 15m window
    const dir = createTempDir("paseo-lark-inq-gate-");
    let nowMs = 1_700_000_000_000;
    const inqStore = new OutboundInquiryStore(path.join(dir, "inquiries.json"), { now: () => nowMs });
    const inq = inqStore.register({
      originAgentId: "fg_biz_1",
      chatId: "dm_lidan",
      chatName: "李丹",
      chatType: "p2p",
      sentMsgId: "msg_ai_push_1",
      questionText: "输入文字自动出结果加上了，推 PPE 在构建，等几分钟看下",
      topicText: "补齐自动搜索防抖并推 PPE",
    });

    // Quoting owner's manual casual message 2m later -> must NOT match inquiry
    assert.equal(
      inqStore.matchIncoming({
        chatId: "dm_lidan",
        chatType: "p2p",
        anchor: "",
        rootId: "",
        parentId: "msg_owner_manual_chatter",
        createTime: Math.floor((nowMs + 120_000) / 1000),
        atMeDirect: false,
        atAll: false,
        mentionsOthers: false,
        content: "你现在用的啥模型",
      }),
      null,
    );
    // Unquoted message 2m later still matches inquiry candidate (then gated by pre-router in bridge)
    assert.equal(
      inqStore.matchIncoming({
        chatId: "dm_lidan",
        chatType: "p2p",
        anchor: "",
        rootId: "",
        parentId: "",
        createTime: Math.floor((nowMs + 120_000) / 1000),
        atMeDirect: false,
        atAll: false,
        mentionsOthers: false,
        content: "搜索这时候不能滑走哦",
      })?.id,
      inq.id,
    );

    // 2. Pre-router ignores isAgentSent when detecting live owner activity and labels AI-sent vs manual
    const aiOnlyInput: PreRouterInput = {
      chatId: "dm_lidan",
      chatName: "李丹",
      chatType: "p2p",
      anchor: "",
      followUpReason: null,
      incomingMessages: [
        { msgId: "m_in", senderId: "u_ld", senderName: "李丹", content: "这个阴影可以去了", timestamp: 1700000100, atMe: false },
      ],
      quotedMessages: [
        { msgId: "m_q", senderName: "徐帅武", content: "AI实现的还是太糙了", direction: "out", isAgentSent: false },
      ],
      recentTimeline: [
        { msgId: "m_ai", senderName: "徐帅武", direction: "out", content: "刚推 PPE 了", createTime: 1700000050, isAgentSent: true },
      ],
      inflightDraft: null,
      candidates: [],
    };
    assert.equal(isOwnerActiveRecently(aiOnlyInput), false);
    const [, userMsg] = buildPreRouterMessages(aiOnlyInput, false);
    assert.match(userMsg.content, /我\(AI代发\): 刚推 PPE 了/);
    assert.match(userMsg.content, /\[msgId=m_q\] 我\(主人\): AI实现的还是太糙了/);

    // 3. Bridge: matchedInquiry goes through checkOwnerResponded + preRoute (never bypasses pre-router)
    const dbPath = path.join(dir, "messages.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE chats (chat_id TEXT PRIMARY KEY, name TEXT, chat_type INTEGER, updated_at TEXT);
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        msg_id TEXT, chat_id TEXT, chat_name TEXT, chat_type INTEGER,
        scope TEXT, anchor TEXT, root_id TEXT, parent_id TEXT,
        sender_id TEXT, sender_name TEXT, msg_type INTEGER, msg_type_name TEXT,
        content TEXT, content_data TEXT, position INTEGER, create_time INTEGER, direction TEXT
      );
      CREATE TABLE agent_sent (msg_id TEXT PRIMARY KEY, sent_at INTEGER);
      CREATE TABLE reaction_events (id INTEGER PRIMARY KEY AUTOINCREMENT, msg_id TEXT, user_id TEXT, reaction_type TEXT, is_cancelled INTEGER, create_time INTEGER);
    `);
    db.prepare("INSERT INTO chats VALUES (?, ?, ?, ?)").run("dm_lidan", "李丹", 1, "2026-12-24");
    const nowSec = Math.floor(Date.now() / 1000);
    const insMsg = db.prepare(
      "INSERT INTO messages (msg_id, chat_id, chat_name, chat_type, scope, anchor, root_id, parent_id, sender_id, sender_name, msg_type, msg_type_name, content, content_data, position, create_time, direction) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insMsg.run("m0", "dm_lidan", "李丹", 1, "", "", "", "", "u_ld", "李丹", 4, "TEXT", "init", "", 1, nowSec - 100, "in");

    const settings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      dmMode: "all_auto",
      debounceSeconds: 0,
      myDisplayNames: "徐帅武",
      includeBots: true,
    });

    const inquiryDispatches: string[] = [];
    const defaultDispatches: string[] = [];
    let nextPreRoute: { action: "ignore" | "route_to_agent" | "route_default"; targetAgentId?: string | null; bypassed?: boolean } = {
      action: "ignore",
    };
    let ownerResponded = false;

    const bridge = new LarkMessageBridge({
      getSettings: () => settings,
      findPendingDraftId: () => null,
      matchInquiry: () => inq,
      checkOwnerResponded: () => ({ responded: ownerResponded, reason: ownerResponded ? "owner replied" : undefined }),
      preRoute: async () => nextPreRoute,
      dispatchToInquiry: async ({ inquiry, prompt }) => {
        inquiryDispatches.push(`${inquiry.originAgentId}:${prompt.includes("搜索") || prompt.includes("回落") ? "ok" : "msg"}`);
        return { ok: true, output: "ok" };
      },
      dispatchToChat: async ({ chatId }) => {
        defaultDispatches.push(chatId);
        return { ok: true, agentId: "bg_default", output: "ok" };
      },
      onStatusChange: () => {},
    });

    await bridge.pollOnce(true);

    // 3a. Casual chatter ignored by pre-router -> MUST NOT call dispatchToInquiry or dispatchToChat
    nextPreRoute = { action: "ignore" };
    insMsg.run("m1", "dm_lidan", "李丹", 1, "", "", "", "", "u_ld", "李丹", 4, "TEXT", "变相降薪，，", "", 2, nowSec, "in");
    await bridge.pollOnce(true);
    assert.equal(inquiryDispatches.length, 0);
    assert.equal(defaultDispatches.length, 0);

    // 3b. Business reply confirmed by pre-router -> routes via dispatchToInquiry (preserving inquiry prompt!)
    nextPreRoute = { action: "route_to_agent", targetAgentId: "fg_biz_1" };
    insMsg.run("m2", "dm_lidan", "李丹", 1, "", "", "", "", "u_ld", "李丹", 4, "TEXT", "搜索这时候不能滑走哦", "", 3, nowSec + 1, "in");
    await bridge.pollOnce(true);
    assert.equal(inquiryDispatches.length, 1);
    assert.equal(defaultDispatches.length, 0);

    // 3c. Owner already responded during debounce -> skipped even with matchedInquiry
    ownerResponded = true;
    insMsg.run("m3", "dm_lidan", "李丹", 1, "", "", "", "", "u_ld", "李丹", 4, "TEXT", "你们用的啥模型", "", 4, nowSec + 2, "in");
    await bridge.pollOnce(true);
    assert.equal(inquiryDispatches.length, 1);
    ownerResponded = false;

    // 3d. Pre-router bypassed (disabled/shadow/error) -> falls back to dispatchToInquiry
    nextPreRoute = { action: "route_default", bypassed: true };
    insMsg.run("m4", "dm_lidan", "李丹", 1, "", "", "", "", "u_ld", "李丹", 4, "TEXT", "回落测试", "", 5, nowSec + 3, "in");
    await bridge.pollOnce(true);
    assert.equal(inquiryDispatches.length, 2);

    // 3e. Active pre-router explicitly returns route_default (unrelated new topic) -> goes to default chat inbox, NOT originAgentId
    nextPreRoute = { action: "route_default" };
    insMsg.run("m5", "dm_lidan", "李丹", 1, "", "", "", "", "u_ld", "李丹", 4, "TEXT", "顺便帮我查下另一个项目的权限", "", 6, nowSec + 4, "in");
    await bridge.pollOnce(true);
    assert.equal(inquiryDispatches.length, 2);
    assert.deepEqual(defaultDispatches, ["dm_lidan"]);

    db.close();
  });
});
