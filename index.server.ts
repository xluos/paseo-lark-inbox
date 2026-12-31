import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  AI_REPLY_WATERMARK,
  approveDraftRpc,
  checkAuthRpc,
  controlListenerRpc,
  deleteDraftRpc,
  ensureAgentRpc,
  formatReactionLabel,
  getChatMessagesRpc,
  getSnapshotRpc,
  getTokenStatsRpc,
  ignoreDraftRpc,
  inboxWatch,
  larkInboxSettings,
  listAgentsRpc,
  listProjectsRpc,
  listProviderModelsRpc,
  listWorkspacesRpc,
  mergeAutoAllowedGroupChatIds,
  promoteSessionRpc,
  reactDraftRpc,
  reviseDraftRpc,
  searchEntitiesRpc,
  untrackInquiryRpc,
  type BridgeStatus,
  type EntitySearchItem,
  type InboxSnapshot,
  type LarkInboxSettings,
  type LarkReactionType,
} from "./shared/contracts";
import { LarkMessageBridge } from "./server/bridge";
import {
  ChatAgentRouter,
  resolveFullProvider,
  resolveModeIdForProvider,
  resolveThinkingForModel,
  resolveValidCwd,
} from "./server/chat-agents";
import {
  filterIdsEligibleForOnlineLookup,
  findCachedP2pChatIdBySenderId,
  markOnlineLookupMisses,
  resolveCachedChatMeta,
  resolveCachedEntityLabels,
  searchCachedChats,
  searchCachedSenders,
  upsertCachedChats,
  upsertCachedSenders,
} from "./server/entity-labels";
import { OutboundInquiryStore } from "./server/inquiries";
import {
  addLarkReaction,
  checkLarkAuthOnline,
  forwardLarkMessages,
  parseLarkOnlineSearchOutput,
  pullSelfReactionsForMessages,
  queryChatMetaBatch,
  querySenderNamesBatch,
  resolveP2pChatIdOnline,
  searchLarkOnline,
  sendLarkReply,
  stopAgentViaCli,
} from "./server/lark-cli";
import { ListenerManager } from "./server/listener";
import { expandHome, parseCsvList, readLocalAccountInfo, resolvePaths, type ResolvedPaths } from "./server/paths";
import { isExternalFeishuHandoffPrompt } from "./server/queue-coalesce";
import {
  appendRouterUsageRecord,
  evaluateFastPreRouterRule,
  extractOwnerUserMessageSummary,
  hasIncomingMediaLinkOrQuestion,
  isOwnerActiveRecently,
  runPreRouter,
  shouldApplyPreRouterDecision,
  type PreRouterCandidateSession,
  type PreRouterInput,
} from "./server/pre-router";
import {
  buildProjectContextSummaries,
  countKeywordMatches,
  parseExplicitSelfCommandTarget,
  resolveExplicitTargetMatch,
  type PreRouterProjectCandidate,
} from "./server/project-context";
import { SelfCommandReactionTracker } from "./server/self-command-reaction";
import {
  ChatSessionAffinityStore,
  DEFAULT_AFFINITY_RETENTION_MS,
  formatRelativeAgeZh,
  rankChatAffinityRecords,
  type ChatSessionAffinityRecord,
} from "./server/session-affinity";
import {
  findP2pChatIdBySenderId,
  hasOwnerManualReplyAfter,
  readChatTimeline,
  readMessageById,
  resolveChatMetaFromDb,
  resolveEffectiveReplyMode,
  resolveLocalEntityLabels,
  searchLocalChatsDetailed,
  searchLocalSenders,
} from "./server/sqlite-reader";
import { DraftStore } from "./server/store";
import { computeLarkTokenStats } from "./server/token-stats";
import {
  buildAssistantSystemPrompt,
  buildGeneralAgentLarkHint,
  buildReplyStyleGuidance,
  collectGroupMentions,
  createLarkAgentTools,
  ExternalTurnGuard,
  formatOutboundContentSummary,
  GENERAL_LARK_TOOL_NAMES,
  resolveChatsBoundToAgent,
  SAFE_LARK_TOOL_NAMES,
} from "./server/tools";

const DEFAULT_SETTINGS: LarkInboxSettings = larkInboxSettings.schema.parse({});

export default function contribute(server: PluginServerContext) {
  let settings: LarkInboxSettings = DEFAULT_SETTINGS;
  const settingsHandle = server.registerSettings(larkInboxSettings);

  const initialPaths = resolvePaths(settings);
  const store = new DraftStore(initialPaths.statePath);
  const chatRouter = new ChatAgentRouter(initialPaths.chatAgentsPath);
  const inquiryStore = new OutboundInquiryStore(initialPaths.inquiriesPath);
  const sessionAffinity = new ChatSessionAffinityStore(initialPaths.sessionAffinityPath);
  const externalTurnGuard = new ExternalTurnGuard();
  const knownAssistantIds = new Set<string>();
  const staleBoundAgentIds = new Set<string>();
  const pendingAutoAllowGroupIds = new Set<string>();
  let autoAllowGroupsLoadedPath = "";
  const workspaceProjectCache = new Map<string, string>();
  const agentLastUserMsgCache = new Map<
    string,
    { updatedAt: string; text: string; fetchedAt: number }
  >();
  const agentRecentReadChats = new Map<
    string,
    Array<{ chatId: string; chatName: string; at: number }>
  >();
  const snapshotSubscribers = new Set<(snapshot: InboxSnapshot) => void>();

  const fetchAgentLastUserMessage = async (
    paseo: Parameters<typeof chatRouter.attachPaseo>[0],
    agentId: string,
    updatedAt: string,
  ): Promise<string> => {
    const cached = agentLastUserMsgCache.get(agentId);
    const now = Date.now();
    if (cached && cached.updatedAt === updatedAt && now - cached.fetchedAt < 30_000) {
      return cached.text;
    }
    let text = "";
    try {
      const tl = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 120 });
      const entries = (tl.entries ?? []) as Array<{ item?: { type?: string; text?: string } }>;
      text = extractOwnerUserMessageSummary(entries);
    } catch {
      // non-fatal
    }
    agentLastUserMsgCache.set(agentId, { updatedAt, text, fetchedAt: now });
    if (agentLastUserMsgCache.size > 80) {
      const oldestKey = agentLastUserMsgCache.keys().next().value;
      if (oldestKey) agentLastUserMsgCache.delete(oldestKey);
    }
    return text;
  };

  const listPaseoProjectsForRouter = async (
    paseo: Parameters<typeof chatRouter.attachPaseo>[0] | null,
  ): Promise<Array<{ id?: string; name: string; cwd: string }>> => {
    if (!paseo) return [];
    const out: Array<{ id?: string; name: string; cwd: string }> = [];
    const seen = new Set<string>();
    try {
      const res = await paseo.projects.list();
      for (const p of res.projects ?? []) {
        const cwd = (p.projectRootPath || "").trim();
        if (!cwd || seen.has(cwd)) continue;
        seen.add(cwd);
        out.push({
          id: p.projectId,
          name: (p.projectCustomName || p.projectDisplayName || cwd.split("/").filter(Boolean).pop() || cwd).trim(),
          cwd,
        });
      }
    } catch {
      // fallback to workspaces below
    }
    if (out.length === 0) {
      try {
        const wsRes = await paseo.workspaces.list();
        for (const w of wsRes.entries ?? []) {
          if (w.internal || w.background || w.archivingAt) continue;
          const cwd = (w.projectRootPath || w.workspaceDirectory || "").trim();
          if (!cwd || seen.has(cwd)) continue;
          seen.add(cwd);
          out.push({
            id: w.projectId || w.id,
            name: (w.projectDisplayName || w.title || cwd.split("/").filter(Boolean).pop() || w.id).trim(),
            cwd,
          });
        }
      } catch {
        // ignore
      }
    }
    return out;
  };

  const loadPendingAutoAllowGroups = (filePath: string) => {
    if (autoAllowGroupsLoadedPath === filePath) return;
    autoAllowGroupsLoadedPath = filePath;
    pendingAutoAllowGroupIds.clear();
    if (!existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { chatIds?: unknown };
      if (Array.isArray(parsed.chatIds)) {
        for (const raw of parsed.chatIds) {
          if (typeof raw === "string" && raw.trim()) {
            pendingAutoAllowGroupIds.add(raw.trim());
          }
        }
      }
    } catch {
      // ignore corrupt file
    }
  };

  const savePendingAutoAllowGroups = (filePath: string) => {
    if (!filePath) return;
    try {
      mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      writeFileSync(tmp, JSON.stringify({ chatIds: [...pendingAutoAllowGroupIds].sort() }, null, 2), "utf8");
      renameSync(tmp, filePath);
    } catch {
      // non-fatal
    }
  };

  const reconcilePendingAutoAllowGroups = () => {
    const paths = resolvePaths(settings);
    loadPendingAutoAllowGroups(paths.autoAllowGroupsPath);
    if (pendingAutoAllowGroupIds.size === 0) return;
    const merged = mergeAutoAllowedGroupChatIds(settings, pendingAutoAllowGroupIds);
    const stillPending = new Set(merged.addedIds);
    let changed = false;
    for (const id of [...pendingAutoAllowGroupIds]) {
      if (!stillPending.has(id)) {
        pendingAutoAllowGroupIds.delete(id);
        changed = true;
      }
    }
    if (changed) {
      savePendingAutoAllowGroups(paths.autoAllowGroupsPath);
    }
  };

  const getEffectiveSettings = (): LarkInboxSettings => {
    if (pendingAutoAllowGroupIds.size === 0) return settings;
    const merged = mergeAutoAllowedGroupChatIds(settings, pendingAutoAllowGroupIds);
    if (!merged.changed) return settings;
    return {
      ...settings,
      groupAllowChatIds: merged.nextCsv,
    };
  };

  const maybeAutoAllowGroupAfterSelfCommand = (chatId: string, chatName: string, chatType: string) => {
    if (chatType !== "group" && chatType !== "topic_group") return;
    const cid = chatId.trim();
    if (!cid) return;
    const paths = resolvePaths(settings);
    loadPendingAutoAllowGroups(paths.autoAllowGroupsPath);
    const merged = mergeAutoAllowedGroupChatIds(settings, [cid]);
    if (!merged.changed) return;
    if (pendingAutoAllowGroupIds.has(cid)) return;
    pendingAutoAllowGroupIds.add(cid);
    savePendingAutoAllowGroups(paths.autoAllowGroupsPath);
    console.log(
      `[lark-inbox] auto-whitelisted group "${chatName || cid}" (${cid}) after owner /ai command`,
    );
    scheduleBroadcast();
  };

  loadPendingAutoAllowGroups(initialPaths.autoAllowGroupsPath);

  const resolveProjectIdForWorkspace = async (
    workspaceId: string | null | undefined,
    paseoOverride?: Parameters<typeof chatRouter.attachPaseo>[0] | null,
  ): Promise<string | null> => {
    const wsId = workspaceId?.trim() || "";
    if (!wsId) return null;
    const cached = workspaceProjectCache.get(wsId);
    if (cached) return cached;
    const paseo = paseoOverride ?? chatRouter.getPaseo();
    if (!paseo) return null;
    try {
      const res = await paseo.workspaces.list();
      for (const w of res.entries ?? []) {
        if (w.id && w.projectId) {
          workspaceProjectCache.set(w.id, w.projectId);
        }
      }
      return workspaceProjectCache.get(wsId) ?? null;
    } catch {
      return null;
    }
  };

  let lastBroadcastKey = "";
  let broadcastScheduled = false;
  const scheduleBroadcast = () => {
    if (broadcastScheduled) return;
    broadcastScheduled = true;
    setTimeout(() => {
      broadcastScheduled = false;
      const snap = buildSnapshot();
      const key = JSON.stringify({
        drafts: snap.drafts,
        activeInquiries: snap.activeInquiries,
        staleBoundAgentIds: snap.staleBoundAgentIds,
        autoAllowedGroupChatIds: snap.autoAllowedGroupChatIds,
        status: { ...snap.status, lastPollAt: null },
      });
      if (key === lastBroadcastKey) return;
      lastBroadcastKey = key;
      for (const cb of snapshotSubscribers) {
        try {
          cb(snap);
        } catch {
          // ignore
        }
      }
    }, 50);
  };

  const getActiveBoundAgentId = (
    chatId: string,
    targetSettings: LarkInboxSettings = settings,
  ): string => {
    const id = targetSettings.chatWorkspaces?.[chatId]?.agentId?.trim() || "";
    if (!id || staleBoundAgentIds.has(id)) return "";
    return id;
  };

  const getActiveStaleBoundAgentIds = (): string[] => {
    if (staleBoundAgentIds.size === 0) return [];
    const active = new Set<string>();
    for (const binding of Object.values(settings.chatWorkspaces ?? {})) {
      const id = binding?.agentId?.trim() || "";
      if (id && staleBoundAgentIds.has(id)) {
        active.add(id);
      }
    }
    return [...active].sort();
  };

  const markBoundAgentStale = (agentId: string, reason: string): boolean => {
    const trimmed = agentId.trim();
    if (!trimmed) return false;
    const isNew = !staleBoundAgentIds.has(trimmed);
    staleBoundAgentIds.add(trimmed);
    knownAssistantIds.delete(trimmed);
    const affectsChatBinding = Object.values(settings.chatWorkspaces ?? {}).some(
      (b) => b?.agentId?.trim() === trimmed,
    );
    if (affectsChatBinding) {
      if (isNew) {
        console.log(
          `[lark-inbox] bound foreground agent ${trimmed} marked stale (${reason}); falling back to workspace/default routing`,
        );
      }
      scheduleBroadcast();
    }
    return affectsChatBinding;
  };

  const isBoundForegroundAgent = (agentId: string): boolean => {
    const trimmed = agentId.trim();
    if (!trimmed || staleBoundAgentIds.has(trimmed)) return false;
    for (const binding of Object.values(settings.chatWorkspaces ?? {})) {
      if (binding?.agentId?.trim() === trimmed) return true;
    }
    return false;
  };

  const cancelManagedBackgroundAgents = (
    agentIds: string[],
    paths: ResolvedPaths,
    reason: string,
  ): void => {
    const unique = [...new Set(agentIds.map((id) => id.trim()).filter(Boolean))];
    for (const agentId of unique) {
      if (isBoundForegroundAgent(agentId)) continue;
      const isManaged = knownAssistantIds.has(agentId) || chatRouter.isKnownAgent(agentId);
      if (!isManaged) continue;
      void stopAgentViaCli(paths, agentId).then((res) => {
        if (res.ok) {
          console.log(`[lark-inbox] stopped inflight background agent ${agentId}: ${reason}`);
        } else {
          console.warn(`[lark-inbox] failed to stop background agent ${agentId}: ${res.output}`);
        }
      });
    }
  };

  const isForegroundAffinityEligibleAgent = (agentId: string): boolean => {
    const id = agentId.trim();
    if (!id || id === "external-mcp") return false;
    if (staleBoundAgentIds.has(id)) return false;
    if (settings.targetAgentId && id === settings.targetAgentId) return false;
    if (chatRouter.isKnownAgent(id) && !isBoundForegroundAgent(id)) return false;
    return true;
  };

  const listener = new ListenerManager(scheduleBroadcast);
  const selfCommandReactions = new SelfCommandReactionTracker();
  const processingDraftToSelfCmdMsg = new Map<string, string>();
  const bridge = new LarkMessageBridge({
    getSettings: () => getEffectiveSettings(),
    findPendingDraftId: (chatId, anchor) => store.findPendingByGroup(chatId, anchor)?.id ?? null,
    getGroupAutoReplyState: (chatId, anchor) => store.getGroupAutoReplyState(chatId, anchor),
    isBoundAgentStale: (agentId) => staleBoundAgentIds.has(agentId),
    hasRecentChatAffinity: (chatId) => {
      if (sessionAffinity.hasRecentAffinity(chatId)) return true;
      if (
        inquiryStore
          .listActive({ includeSilent: true })
          .some((i) => i.chatId === chatId && isForegroundAffinityEligibleAgent(i.originAgentId))
      ) {
        return true;
      }
      const cutoff = Date.now() - 48 * 60 * 60 * 1000;
      return store
        .list()
        .some(
          (d) =>
            d.chatId === chatId &&
            Boolean(d.originAgentId) &&
            isForegroundAffinityEligibleAgent(d.originAgentId || "") &&
            d.updatedAt >= cutoff,
        );
    },
    matchInquiry: (msg, isGroupFollowUp) => inquiryStore.matchIncoming(msg, { isGroupFollowUp }),
    matchInquiryReaction: (params) => inquiryStore.matchReaction(params),
    dispatchToInquiry: async ({ inquiry, prompt, paths }) => {
      const res = await chatRouter.sendToAgentById(inquiry.originAgentId, prompt, paths);
      if (res.ok) {
        inquiryStore.recordReply(inquiry.id);
        if (isForegroundAffinityEligibleAgent(inquiry.originAgentId)) {
          sessionAffinity.recordInteraction({
            chatId: inquiry.chatId,
            chatName: inquiry.chatName,
            agentId: inquiry.originAgentId,
            source: "inquiry_reply",
            topic: inquiry.topicText || inquiry.questionText,
          });
        }
      } else if (/not found|archived|unknown agent/i.test(res.output)) {
        inquiryStore.remove(inquiry.id);
        sessionAffinity.removeAgent(inquiry.originAgentId);
      }
      return res;
    },
    preRoute: async ({
      batch,
      followUpReason,
      isSelfCommand,
      selfCommandInstruction,
      settings: curSettings,
      paths,
    }) => {
      const routeOnly = Boolean(isSelfCommand);
      const explicitTarget =
        routeOnly && selfCommandInstruction
          ? parseExplicitSelfCommandTarget(selfCommandInstruction)
          : null;

      if (!curSettings.preRouterEnabled && !explicitTarget) {
        return { action: "route_default", bypassed: true };
      }
      // Deterministic bypass: explicit bound foreground session for this chat (unless owner explicitly passed #target in /ai)
      const boundAgentId = !explicitTarget ? getActiveBoundAgentId(batch.chatId, curSettings) : "";
      if (boundAgentId) {
        const livePaseoCheck = chatRouter.getPaseo();
        if (!livePaseoCheck) {
          return { action: "route_default" };
        }
        try {
          const checkList = await livePaseoCheck.agents.list();
          const matched = checkList.entries.find((e) => e.agent.id === boundAgentId)?.agent;
          if (matched && !matched.archivedAt) {
            return { action: "route_default" };
          }
          markBoundAgentStale(
            boundAgentId,
            matched?.archivedAt ? "archived (detected in preRoute)" : "not found (detected in preRoute)",
          );
        } catch {
          return { action: "route_default" };
        }
      }
      // Build lightweight recent timeline (10 msgs) + quoted parent messages + chat history brief + full candidate index
      const acct = readLocalAccountInfo(paths, curSettings.region);
      const hasDb = existsSync(paths.dbPath);
      const timeline = hasDb
        ? readChatTimeline(paths.dbPath, batch.chatId, {
            myUserId: acct.userId,
            limit: 10,
            ...(batch.anchor ? { anchor: batch.anchor } : {}),
          }).messages.map((m) => ({
            msgId: m.msgId,
            anchor: m.anchor,
            ...(m.parentId ? { parentId: m.parentId } : {}),
            ...(m.quotedMessage
              ? {
                  quotedMessage: {
                    msgId: m.quotedMessage.msgId,
                    senderName: m.quotedMessage.senderName || m.quotedMessage.senderId,
                    direction: m.quotedMessage.direction,
                    content: m.quotedMessage.content,
                  },
                }
              : {}),
            senderName: m.senderName || m.senderId,
            direction: m.direction,
            content: m.content,
            createTime: m.createTime,
            isAgentSent: m.isAgentSent,
          }))
        : [];
      const timelineByMsgId = new Map(timeline.map((m) => [m.msgId, m]));

      // Resolve quoted parent messages for incoming messages if any
      const quotedMessages: Array<{
        msgId: string;
        senderName: string;
        content: string;
        direction?: "in" | "out";
        isAgentSent?: boolean;
      }> = [];
      if (hasDb) {
        const seenQuoted = new Set<string>();
        for (const inc of batch.messages) {
          const fullRow = readMessageById(paths.dbPath, inc.msgId);
          const pid = fullRow?.parentId?.trim() || "";
          if (!pid || seenQuoted.has(pid)) continue;
          seenQuoted.add(pid);
          const parentRow = readMessageById(paths.dbPath, pid);
          if (parentRow) {
            const tlMatch = timelineByMsgId.get(parentRow.msgId);
            const isOut =
              tlMatch?.direction === "out" ||
              parentRow.direction === "out" ||
              (Boolean(acct.userId) && parentRow.senderId === acct.userId);
            quotedMessages.push({
              msgId: parentRow.msgId,
              senderName: parentRow.senderName || parentRow.senderId,
              content: parentRow.content,
              direction: isOut ? "out" : "in",
              isAgentSent:
                tlMatch?.isAgentSent ??
                (isOut && parentRow.content.includes(AI_REPLY_WATERMARK)),
            });
          }
        }
      }

      // Build concise brief from archived/current background sessions of this chat
      const archivedForChat = chatRouter.listArchivedSessions(batch.chatId).slice(-2);
      const briefParts: string[] = [];
      for (const a of archivedForChat) {
        if (a.summary?.trim()) briefParts.push(a.summary.trim());
      }
      const chatHistoryBrief = briefParts.join(" | ");

      const activeDraft = store.findActiveByGroup(batch.chatId, batch.anchor);
      const inflightDraft = activeDraft
        ? {
            draftId: activeDraft.id,
            status: activeDraft.status as "processing" | "pending",
            agentId: activeDraft.agentId || "",
            summary:
              activeDraft.reasoning ||
              activeDraft.draftText ||
              activeDraft.messages.map((m) => m.content).join(" / "),
          }
        : null;

      // Candidate index:
      // 1) Foreground sessions that recently interacted with this exact chatId (from affinity ledger,
      //    active + silent 48h outbound inquiries, recent outbound drafts backfill, and promoted-from-chat).
      // 2) Cross-chat active outbound inquiries + other recently active foreground Paseo sessions.
      const nowMs = Date.now();
      const foregroundInquiryIds = new Set(inquiryStore.listActive().map((i) => i.id));
      const allInquiries = inquiryStore
        .listActive({ includeSilent: true })
        .sort((a, b) => {
          const aSame = a.chatId === batch.chatId ? 0 : 1;
          const bSame = b.chatId === batch.chatId ? 0 : 1;
          if (aSame !== bSame) return aSame - bSame;
          return b.createdAt - a.createdAt;
        });

      const livePaseo = chatRouter.getPaseo();
      const foregroundAgents: Array<{
        id: string;
        title: string;
        cwd: string;
        updatedAt: string;
        updatedAtMs: number;
        status: string;
        promotedFromChatId: string;
      }> = [];
      const foregroundAgentById = new Map<string, (typeof foregroundAgents)[number]>();
      let liveAgentsLoaded = false;
      if (livePaseo) {
        try {
          const listRes = await livePaseo.agents.list();
          liveAgentsLoaded = true;
          const fg = listRes.entries
            .map((e) => e.agent)
            .filter(
              (a) =>
                !a.archivedAt &&
                a.status !== "closed" &&
                (a.labels?.["lark-inbox/assistant"] !== "true" ||
                  a.labels?.["lark-inbox/promoted"] === "true"),
            )
            .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
          for (const a of fg) {
            const updatedAtStr = String(a.updatedAt || "");
            const updatedAtMs = Date.parse(updatedAtStr) || 0;
            const entry = {
              id: a.id,
              title: a.title || a.id.slice(0, 8),
              cwd: a.cwd || "",
              updatedAt: updatedAtStr,
              updatedAtMs,
              status: a.status,
              promotedFromChatId: a.labels?.["lark-inbox/promoted-from-chat"] || "",
            };
            foregroundAgents.push(entry);
            foregroundAgentById.set(a.id, entry);
          }
        } catch {
          // non-fatal: proceed with inquiry & affinity candidates only
        }
      }

      const isLiveCandidateAgent = (agentId: string): boolean => {
        if (!isForegroundAffinityEligibleAgent(agentId)) return false;
        if (liveAgentsLoaded && !foregroundAgentById.has(agentId)) return false;
        return true;
      };

      // Build unified per-chat interaction map (persisted affinity + silent/active inquiries + draft backfill + promoted-from-chat)
      const sameChatRecords = new Map<string, ChatSessionAffinityRecord>();
      const sameChatInquiryStatus = new Map<string, "active" | "silent">();

      for (const rec of sessionAffinity.listForChat(batch.chatId, { limit: 20 })) {
        if (!isLiveCandidateAgent(rec.agentId)) continue;
        sameChatRecords.set(rec.agentId, { ...rec, recentTopics: [...rec.recentTopics] });
      }
      const persistedAgentIds = new Set(sameChatRecords.keys());

      for (const inq of allInquiries) {
        if (inq.chatId !== batch.chatId) continue;
        if (!isLiveCandidateAgent(inq.originAgentId)) continue;
        const status: "active" | "silent" = foregroundInquiryIds.has(inq.id) ? "active" : "silent";
        sameChatInquiryStatus.set(inq.originAgentId, status);
        const topic = (inq.topicText || inq.questionText || "").trim().slice(0, 120);
        const inqTs = Math.max(inq.createdAt, inq.repliedAt ?? 0);
        const existing = sameChatRecords.get(inq.originAgentId);
        if (existing) {
          existing.lastInteractionAt = Math.max(existing.lastInteractionAt, inqTs);
          if (topic && !existing.recentTopics.some((t) => t.startsWith(topic.slice(0, 24)))) {
            existing.recentTopics = [topic, ...existing.recentTopics].slice(0, 3);
          }
        } else {
          sameChatRecords.set(inq.originAgentId, {
            chatId: batch.chatId,
            chatName: batch.chatName || inq.chatName,
            agentId: inq.originAgentId,
            outboundCount: 1,
            replyCount: inq.replyCount,
            routedCount: 0,
            promoted: false,
            firstInteractionAt: inq.createdAt,
            lastInteractionAt: inqTs,
            lastSource: inq.repliedAt ? "inquiry_reply" : "outbound",
            recentTopics: topic ? [topic] : [],
          });
        }
      }

      // Backfill historical outbound drafts (within 7 days) for sessions not yet tracked in sessionAffinity
      const backfillCutoff = nowMs - DEFAULT_AFFINITY_RETENTION_MS;
      for (const d of store.list()) {
        if (d.chatId !== batch.chatId) continue;
        const originId = d.originAgentId?.trim() || "";
        if (!originId || persistedAgentIds.has(originId)) continue;
        if (!isLiveCandidateAgent(originId)) continue;
        const draftTs = d.updatedAt || d.createdAt || 0;
        if (draftTs < backfillCutoff) continue;
        const topic = (d.reasoning || d.draftText || "")
          .replace(/———\s*AI代[答发]\s*[\u200B\u2060]*$/u, "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 120);
        const existing = sameChatRecords.get(originId);
        if (existing) {
          existing.outboundCount += 1;
          existing.lastInteractionAt = Math.max(existing.lastInteractionAt, draftTs);
          existing.firstInteractionAt = Math.min(existing.firstInteractionAt, draftTs);
          if (topic && !existing.recentTopics.some((t) => t.startsWith(topic.slice(0, 24)))) {
            existing.recentTopics = [...existing.recentTopics, topic].slice(0, 3);
          }
        } else {
          sameChatRecords.set(originId, {
            chatId: batch.chatId,
            chatName: batch.chatName || d.chatName,
            agentId: originId,
            outboundCount: 1,
            replyCount: 0,
            routedCount: 0,
            promoted: false,
            firstInteractionAt: draftTs,
            lastInteractionAt: draftTs,
            lastSource: "outbound",
            recentTopics: topic ? [topic] : [],
          });
        }
      }

      // Always include unbound promoted sessions originated from this exact chat (never cut off by Top 10)
      for (const fg of foregroundAgents) {
        if (fg.promotedFromChatId !== batch.chatId) continue;
        const existing = sameChatRecords.get(fg.id);
        if (existing) {
          existing.promoted = true;
          if (fg.updatedAtMs > 0) {
            existing.lastInteractionAt = Math.max(existing.lastInteractionAt, fg.updatedAtMs);
          }
        } else {
          const ts = fg.updatedAtMs || nowMs;
          sameChatRecords.set(fg.id, {
            chatId: batch.chatId,
            chatName: batch.chatName || batch.chatId,
            agentId: fg.id,
            outboundCount: 0,
            replyCount: 0,
            routedCount: 0,
            promoted: true,
            firstInteractionAt: ts,
            lastInteractionAt: ts,
            lastSource: "promoted",
            recentTopics: [],
          });
        }
      }

      // Also surface foreground sessions that recently called lark_read_messages on THIS chat
      // (in-memory 24h signal — enriches same-chat affinity without bypassing group allowlists).
      const readCutoff = nowMs - 24 * 60 * 60 * 1000;
      for (const [aid, reads] of agentRecentReadChats.entries()) {
        if (!isLiveCandidateAgent(aid)) continue;
        const matchRead = reads.find((r) => r.chatId === batch.chatId && r.at >= readCutoff);
        if (!matchRead) continue;
        const existing = sameChatRecords.get(aid);
        const readTopic = `读取过 ${matchRead.chatName || batch.chatName || batch.chatId} 聊天记录`;
        if (existing) {
          existing.lastInteractionAt = Math.max(existing.lastInteractionAt, matchRead.at);
          if (!existing.recentTopics.some((t) => t.startsWith("读取过"))) {
            existing.recentTopics = [readTopic, ...existing.recentTopics].slice(0, 3);
          }
        } else {
          sameChatRecords.set(aid, {
            chatId: batch.chatId,
            chatName: batch.chatName || matchRead.chatName || batch.chatId,
            agentId: aid,
            outboundCount: 0,
            replyCount: 0,
            routedCount: 1,
            promoted: false,
            firstInteractionAt: matchRead.at,
            lastInteractionAt: matchRead.at,
            lastSource: "routed",
            recentTopics: [readTopic],
          });
        }
      }

      const rankedAffinity = rankChatAffinityRecords([...sameChatRecords.values()], nowMs, 6);

      // Build global per-agent Feishu contacts & recent topics map (7d window) so ANY foreground
      // candidate exposes which Feishu colleagues/groups it has been working with.
      const agentFeishuContactsMap = new Map<string, string[]>();
      const agentFeishuTopicsMap = new Map<string, string[]>();
      const pushAgentFeishu = (agentId: string, contactName: string, topic: string) => {
        if (!agentId || !isLiveCandidateAgent(agentId)) return;
        const cname = contactName.trim();
        if (cname) {
          const list = agentFeishuContactsMap.get(agentId) ?? [];
          if (!list.includes(cname) && list.length < 4) {
            list.push(cname);
            agentFeishuContactsMap.set(agentId, list);
          }
        }
        const cleanedTopic = topic
          .replace(/———\s*AI代[答发]\s*[\u200B\u2060]*$/u, "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 90);
        if (cleanedTopic) {
          const tlist = agentFeishuTopicsMap.get(agentId) ?? [];
          if (!tlist.some((t) => t.startsWith(cleanedTopic.slice(0, 20))) && tlist.length < 2) {
            tlist.push(cleanedTopic);
            agentFeishuTopicsMap.set(agentId, tlist);
          }
        }
      };
      for (const rec of sessionAffinity.listRecent(DEFAULT_AFFINITY_RETENTION_MS)) {
        pushAgentFeishu(rec.agentId, rec.chatName || rec.chatId, rec.recentTopics[0] ?? "");
      }
      for (const [aid, reads] of agentRecentReadChats.entries()) {
        const fresh = reads.filter((r) => r.at >= readCutoff);
        if (fresh.length === 0) {
          agentRecentReadChats.delete(aid);
          continue;
        }
        if (fresh.length !== reads.length) agentRecentReadChats.set(aid, fresh);
        for (const r of fresh) {
          pushAgentFeishu(aid, r.chatName || r.chatId, "");
        }
      }
      for (const inq of allInquiries) {
        pushAgentFeishu(inq.originAgentId, inq.chatName || inq.chatId, inq.topicText || inq.questionText);
      }
      for (const d of store.list()) {
        const oid = d.originAgentId?.trim() || "";
        if (!oid || (d.updatedAt || d.createdAt || 0) < backfillCutoff) continue;
        pushAgentFeishu(oid, d.chatName || d.chatId, d.reasoning || d.draftText || "");
      }

      // Load Paseo projects when routeOnly (/ai) or explicit #target is active
      let rawProjects: Array<{ id?: string; name: string; cwd: string }> = [];
      let projectCandidates: PreRouterProjectCandidate[] = [];
      if (routeOnly) {
        rawProjects = await listPaseoProjectsForRouter(livePaseo);
        projectCandidates = buildProjectContextSummaries({
          projects: rawProjects,
          defaultWorkspaceCwd: curSettings.defaultWorkspaceCwd,
          chatWorkspaces: curSettings.chatWorkspaces,
          resolveChatName: (cid) => {
            const meta =
              (hasDb ? resolveChatMetaFromDb(paths.dbPath, cid, acct.userId) : null) ??
              resolveCachedChatMeta(paths.entityLabelsPath, cid);
            return meta?.chatName || cid;
          },
          foregroundAgents,
          agentContactsMap: agentFeishuContactsMap,
          formatAge: formatRelativeAgeZh,
          nowMs,
        });
      }

      // Deterministic 0ms shortcut for explicit `/ai #target ...`
      if (explicitTarget) {
        const matchedTarget = resolveExplicitTargetMatch(
          explicitTarget.targetQuery,
          foregroundAgents,
          projectCandidates.length > 0 ? projectCandidates : rawProjects,
        );
        if (matchedTarget) {
          appendRouterUsageRecord(paths.routerUsagePath, {
            ts: Date.now(),
            chatId: batch.chatId,
            chatName: batch.chatName,
            model: "rule/self-cmd-target",
            mode: curSettings.preRouterMode,
            action: matchedTarget.kind === "agent" ? "route_to_agent" : "route_to_project",
            confidence: "high",
            targetAgentId: matchedTarget.kind === "agent" ? matchedTarget.agentId : null,
            targetCwd: matchedTarget.kind === "project" ? matchedTarget.cwd : null,
            applied: true,
            reason: `显式指令 #${explicitTarget.targetQuery} 命中 ${matchedTarget.label}`,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            toolCalls: 0,
            latencyMs: 0,
          });
          if (matchedTarget.kind === "agent") {
            return {
              action: "route_to_agent",
              targetAgentId: matchedTarget.agentId,
              cleanedSelfCommandInstruction: explicitTarget.cleanedInstruction,
              reason: `显式指令 #${explicitTarget.targetQuery} 命中前台会话 ${matchedTarget.label}`,
            };
          }
          return {
            action: "route_to_project",
            targetCwd: matchedTarget.cwd,
            cleanedSelfCommandInstruction: explicitTarget.cleanedInstruction,
            reason: `显式指令 #${explicitTarget.targetQuery} 命中项目 ${matchedTarget.label}`,
          };
        }
        if (!curSettings.preRouterEnabled) {
          return { action: "route_default" };
        }
      }

      const candidates: PreRouterCandidateSession[] = [];
      const seenCandidateIds = new Set<string>();
      const affinityAgentIds = new Set<string>();

      const formatAgentActiveAge = (updatedAtMs?: number): string | undefined => {
        if (!updatedAtMs || updatedAtMs <= 0) return undefined;
        return formatRelativeAgeZh(Math.max(0, Math.floor((nowMs - updatedAtMs) / 1000)));
      };

      for (const item of rankedAffinity) {
        if (seenCandidateIds.has(item.agentId)) continue;
        seenCandidateIds.add(item.agentId);
        affinityAgentIds.add(item.agentId);
        const fg = foregroundAgentById.get(item.agentId);
        const inquiryStatus = sameChatInquiryStatus.get(item.agentId);
        candidates.push({
          agentId: item.agentId,
          kind: inquiryStatus
            ? "outbound_inquiry"
            : item.promoted
              ? "promoted_session"
              : "recent_chat_session",
          title: fg?.title || `近期互动会话 · ${item.chatName || item.chatId}`,
          summary: fg ? `cwd=${fg.cwd || "?"} (${fg.status})` : item.recentTopics[0] || item.chatName,
          lastActiveAgeLabel: formatAgentActiveAge(fg?.updatedAtMs),
          recentFeishuContacts: agentFeishuContactsMap.get(item.agentId),
          sameChatAffinity: {
            totalInteractions: item.totalInteractions,
            outboundCount: item.outboundCount,
            replyCount: item.replyCount,
            routedCount: item.routedCount,
            ageLabel: formatRelativeAgeZh(item.ageSec),
            isMostRecent: item.isMostRecent,
            isMostFrequent: item.isMostFrequent,
            ...(item.promoted ? { promotedFromThisChat: true } : {}),
            ...(inquiryStatus ? { inquiryStatus } : {}),
            recentTopics: item.recentTopics,
          },
        });
      }

      // Cross-chat active outbound inquiries
      for (const inq of allInquiries) {
        if (inq.chatId === batch.chatId) continue;
        if (!foregroundInquiryIds.has(inq.id)) continue;
        if (seenCandidateIds.has(inq.originAgentId) || !isLiveCandidateAgent(inq.originAgentId)) continue;
        seenCandidateIds.add(inq.originAgentId);
        const fg = foregroundAgentById.get(inq.originAgentId);
        candidates.push({
          agentId: inq.originAgentId,
          kind: "outbound_inquiry",
          title: fg?.title || `主动提问回流 · ${inq.chatName || inq.chatId} (跨会话)`,
          summary: `${inq.topicText || inq.questionText}${fg?.cwd ? ` | cwd=${fg.cwd}` : ""}`,
          lastActiveAgeLabel: formatAgentActiveAge(fg?.updatedAtMs),
          recentFeishuContacts: agentFeishuContactsMap.get(inq.originAgentId),
          recentFeishuTopics: agentFeishuTopicsMap.get(inq.originAgentId),
        });
      }

      // Other recently active foreground Paseo sessions (up to 8)
      let otherAdded = 0;
      for (const a of foregroundAgents) {
        if (otherAdded >= 8) break;
        if (seenCandidateIds.has(a.id)) continue;
        seenCandidateIds.add(a.id);
        otherAdded += 1;
        candidates.push({
          agentId: a.id,
          kind: "active_workspace",
          title: a.title,
          summary: `cwd=${a.cwd || "?"} (${a.status})`,
          lastActiveAgeLabel: formatAgentActiveAge(a.updatedAtMs),
          recentFeishuContacts: agentFeishuContactsMap.get(a.id),
          recentFeishuTopics: agentFeishuTopicsMap.get(a.id),
        });
      }

      // Pre-populate latest non-empty user turn for top foreground candidates (30s cached, parallel)
      if (livePaseo && candidates.length > 0) {
        await Promise.all(
          candidates.slice(0, 8).map(async (c) => {
            const fg = foregroundAgentById.get(c.agentId);
            if (!fg) return;
            const lastMsg = await fetchAgentLastUserMessage(livePaseo, fg.id, fg.updatedAt);
            if (lastMsg) {
              c.lastUserMessage = lastMsg;
            }
          }),
        );
      }

      const routerInput: PreRouterInput = {
        mode: routeOnly ? "route_only" : "triage",
        chatId: batch.chatId,
        chatName: batch.chatName,
        chatType: batch.chatType,
        anchor: batch.anchor,
        followUpReason,
        incomingMessages: batch.messages,
        quotedMessages,
        recentTimeline: timeline,
        chatHistoryBrief,
        inflightDraft: routeOnly ? null : inflightDraft,
        candidates,
        ...(projectCandidates.length > 0 ? { projectCandidates } : {}),
      };

      const fastRuleDecision = routeOnly ? null : evaluateFastPreRouterRule(routerInput);
      if (fastRuleDecision) {
        const fastApplied = curSettings.preRouterMode === "active";
        appendRouterUsageRecord(paths.routerUsagePath, {
          ts: Date.now(),
          chatId: batch.chatId,
          chatName: batch.chatName,
          model: "rule/fast-ignore",
          mode: curSettings.preRouterMode,
          action: fastRuleDecision.action,
          confidence: fastRuleDecision.confidence,
          targetAgentId: null,
          applied: fastApplied,
          reason: fastRuleDecision.reason,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          toolCalls: 0,
          latencyMs: 0,
        });
        if (fastApplied) {
          return { action: "ignore", reason: fastRuleDecision.reason };
        }
        return { action: "route_default", reason: fastRuleDecision.reason };
      }

      const decision = await runPreRouter(
        routerInput,
        curSettings,
        {
          toolHandlers: {
            readMoreMessages: ({ limit = 15, beforeCreateTime }) => {
              if (!hasDb) return "本地消息库不可用";
              const res = readChatTimeline(paths.dbPath, batch.chatId, {
                myUserId: acct.userId,
                limit,
                beforeCreateTime,
                ...(batch.anchor ? { anchor: batch.anchor } : {}),
              });
              if (res.messages.length === 0) return "没有更早的消息了";
              return res.messages
                .map((m) => {
                  const quoteTag = m.quotedMessage
                    ? ` [引用 msgId=${m.quotedMessage.msgId} ${m.quotedMessage.direction === "out" ? "我" : m.quotedMessage.senderName || m.quotedMessage.senderId}: 「${m.quotedMessage.content.replace(/\s+/g, " ").slice(0, 100)}」]`
                    : m.parentId
                      ? ` [引用 msgId=${m.parentId}]`
                      : "";
                  return `[ts=${m.createTime} msgId=${m.msgId}]${quoteTag} ${m.direction === "out" ? "我(主人)" : m.senderName || m.senderId}: ${m.content.slice(0, 220)}`;
                })
                .join("\n");
            },
            readMessageById: ({ msgId }) => {
              if (!hasDb) return "本地消息库不可用";
              const row = readMessageById(paths.dbPath, msgId);
              if (!row) return `未找到消息 msgId=${msgId}`;
              return `[ts=${row.createTime} msgId=${row.msgId}] ${row.senderName || row.senderId}: ${row.content}`;
            },
            listActiveSessions: ({ query }) => {
              const scored: Array<{ score: number; agentId: string; line: string }> = [];
              const seenIds = new Set<string>();
              for (const inq of allInquiries) {
                const hay = `${inq.chatName} ${inq.questionText} ${inq.topicText || ""}`;
                const score = countKeywordMatches(hay, query);
                if (score <= 0) continue;
                seenIds.add(inq.originAgentId);
                scored.push({
                  score: score + 2,
                  agentId: inq.originAgentId,
                  line: `[outbound_inquiry] agentId=${inq.originAgentId} | chat=${inq.chatName || inq.chatId} | question=${(inq.topicText || inq.questionText).slice(0, 120)}`,
                });
              }
              for (const a of foregroundAgents) {
                if (seenIds.has(a.id)) continue;
                const contacts = agentFeishuContactsMap.get(a.id) ?? [];
                const topics = agentFeishuTopicsMap.get(a.id) ?? [];
                const cachedLast = agentLastUserMsgCache.get(a.id)?.text || "";
                const hay = `${a.title} ${a.cwd} ${contacts.join(" ")} ${topics.join(" ")} ${cachedLast}`;
                const score = countKeywordMatches(hay, query);
                if (score <= 0) continue;
                seenIds.add(a.id);
                const ageStr = a.updatedAtMs > 0 ? formatRelativeAgeZh(Math.max(0, Math.floor((nowMs - a.updatedAtMs) / 1000))) : "?";
                const contactStr = contacts.length > 0 ? ` | 关联飞书=${contacts.join(",")}` : "";
                scored.push({
                  score,
                  agentId: a.id,
                  line: `[active_workspace] agentId=${a.id} | 活跃=${ageStr} | title=${a.title} | cwd=${a.cwd}${contactStr}`,
                });
              }
              scored.sort((a, b) => b.score - a.score);
              const top = scored.slice(0, 15);
              return {
                text: top.length > 0 ? top.map((s) => s.line).join("\n") : "未找到匹配的活跃会话",
                agentIds: top.map((s) => s.agentId),
              };
            },
            readSessionBrief: async ({ agentId }) => {
              const inq = allInquiries.find((i) => i.originAgentId === agentId);
              const fg = foregroundAgents.find((a) => a.id === agentId);
              const aff = rankedAffinity.find((a) => a.agentId === agentId);
              const contacts = agentFeishuContactsMap.get(agentId) ?? [];
              const topics = agentFeishuTopicsMap.get(agentId) ?? [];
              const parts: string[] = [];
              if (fg) {
                const ageStr = fg.updatedAtMs > 0 ? formatRelativeAgeZh(Math.max(0, Math.floor((nowMs - fg.updatedAtMs) / 1000))) : "?";
                parts.push(`会话标题: ${fg.title} | 活跃=${ageStr} | cwd=${fg.cwd} | status=${fg.status}`);
              }
              if (aff) {
                parts.push(
                  `与当前飞书会话近期互动: 共 ${aff.totalInteractions} 次（发${aff.outboundCount}/收${aff.replyCount}/路由${aff.routedCount}），最近互动 ${formatRelativeAgeZh(aff.ageSec)}${aff.recentTopics.length > 0 ? `，话题=${aff.recentTopics.join(" ; ")}` : ""}`,
                );
              } else if (contacts.length > 0 || topics.length > 0) {
                parts.push(
                  `近期飞书沟通: ${contacts.join(", ") || "无"}${topics.length > 0 ? ` | 话题=${topics.join(" ; ")}` : ""}`,
                );
              }
              if (inq) parts.push(`关联主动提问(${inq.chatName || inq.chatId}): ${inq.topicText || inq.questionText}`);
              if (livePaseo) {
                try {
                  const tl = await livePaseo.agents
                    .ref(agentId)
                    .timeline.refetch({ direction: "tail", limit: 120 });
                  const snippets: string[] = [];
                  for (const row of tl.entries ?? []) {
                    const item = (row as { item?: { type?: string; text?: string } }).item;
                    if (!item || (item.type !== "user_message" && item.type !== "assistant_message")) continue;
                    const cleaned = (item.text ?? "").replace(/\s+/g, " ").trim();
                    if (cleaned) {
                      snippets.push(
                        `${item.type === "user_message" ? "用户" : "助手"}: ${cleaned.slice(0, 180)}`,
                      );
                    }
                  }
                  if (snippets.length > 0) {
                    parts.push("近期对话:\n" + snippets.slice(-4).join("\n"));
                  }
                } catch {
                  // ignore timeline read errors
                }
              }
              return parts.length > 0 ? parts.join("\n") : `未找到会话 ${agentId} 的简报`;
            },
          },
        },
      );

      const applied = shouldApplyPreRouterDecision(decision, {
        mode: curSettings.preRouterMode,
        isGroupFollowUp: Boolean(followUpReason),
        isOwnerActiveRecently: isOwnerActiveRecently(routerInput),
        affinityAgentIds,
        incomingHasMediaOrQuestion: hasIncomingMediaLinkOrQuestion(batch.messages),
        routeOnly,
      });

      appendRouterUsageRecord(paths.routerUsagePath, {
        ts: Date.now(),
        chatId: batch.chatId,
        chatName: batch.chatName,
        model: curSettings.preRouterModel,
        mode: curSettings.preRouterMode,
        action: decision.action,
        confidence: decision.confidence,
        targetAgentId: decision.targetAgentId,
        targetCwd: decision.targetCwd ?? null,
        applied,
        reason: decision.reason,
        inputTokens: decision.usage.inputTokens,
        cachedInputTokens: decision.usage.cachedInputTokens,
        outputTokens: decision.usage.outputTokens,
        toolCalls: decision.toolCalls,
        latencyMs: decision.latencyMs,
      });

      if (!applied) {
        if (curSettings.preRouterMode === "shadow" && decision.action !== "route_default") {
          console.log(
            `[lark-inbox] pre-router [shadow] would ${decision.action} (${decision.confidence}) in ${batch.chatName}: ${decision.reason}`,
          );
        }
        const bypassed = curSettings.preRouterMode !== "active" || !decision.ok;
        return { action: "route_default", ...(bypassed ? { bypassed: true } : {}), reason: decision.reason };
      }

      return {
        action: decision.action,
        targetAgentId: decision.targetAgentId,
        targetCwd: decision.targetCwd ?? null,
        reason: decision.reason,
      };
    },
    dispatchToSpecificAgent: async ({ agentId, chatId, chatName, topic, prompt, isExternalIncoming, paths }) => {
      const wasRunningBeforeSend = isExternalIncoming
        ? await chatRouter.isAgentRunning(agentId)
        : false;
      if (isExternalIncoming && !wasRunningBeforeSend) {
        externalTurnGuard.mark(agentId);
      }
      const res = await chatRouter.sendToAgentById(agentId, prompt, paths, {
        activeTurnBehavior: "queue",
      });
      if (res.ok) {
        if (isExternalIncoming) {
          if (res.queuedBehindRunningTurn) {
            if (!wasRunningBeforeSend) externalTurnGuard.clear(agentId);
            externalTurnGuard.markQueued(agentId, 1 - (res.coalescedCount ?? 0));
          } else {
            externalTurnGuard.mark(agentId);
          }
        }
        if (isForegroundAffinityEligibleAgent(agentId)) {
          sessionAffinity.recordInteraction({
            chatId,
            chatName,
            agentId,
            source: "routed",
            topic,
          });
        }
      } else {
        if (isExternalIncoming && !wasRunningBeforeSend) {
          externalTurnGuard.clear(agentId);
        }
        if (/not found|archived|unknown agent/i.test(res.output)) {
          sessionAffinity.removeAgent(agentId);
        }
      }
      return res;
    },
    onCancelInflight: ({ chatId, anchor, reason, paths }) => {
      const res = store.dismissSupersededByOwnerReplyDetailed(chatId, anchor, "", reason);
      if (res.cancelledProcessingAgentIds.length > 0) {
        cancelManagedBackgroundAgents(res.cancelledProcessingAgentIds, paths, reason);
      }
    },
    onDispatchStart: (batch) => {
      const boundAgentId = getActiveBoundAgentId(batch.chatId);
      const existingAgentId =
        boundAgentId ||
        (settings.sessionMode === "shared"
          ? settings.targetAgentId
          : (chatRouter.getAgentIdForChat(batch.chatId) ?? ""));
      const item = store.upsertProcessing({
        chatId: batch.chatId,
        chatName: batch.chatName,
        chatType: batch.chatType,
        anchor: batch.anchor,
        latestMsgId: batch.latestMsgId,
        replyMode: batch.recommendedReplyMode,
        messages: batch.messages,
        agentId: existingAgentId,
        isSelfCommand: Boolean(batch.isSelfCommand),
      });
      if (batch.isSelfCommand && batch.selfCommandMsgId) {
        const isReactionTrigger = Boolean(batch.selfCommandTriggerReaction);
        if (!isReactionTrigger) {
          maybeAutoAllowGroupAfterSelfCommand(batch.chatId, batch.chatName, batch.chatType);
        }
        if (isReactionTrigger || !settings.selfCommandAutoRecall) {
          processingDraftToSelfCmdMsg.set(item.id, batch.selfCommandMsgId);
          void selfCommandReactions.markProcessing({
            msgId: batch.selfCommandMsgId,
            groupKey: batch.groupKey,
            agentId: existingAgentId,
            paths: resolvePaths(settings),
            region: settings.region,
            ...(isReactionTrigger ? { triggerReaction: batch.selfCommandTriggerReaction } : {}),
            doneReaction: isReactionTrigger ? settings.reactionTriggerDoneEmoji || undefined : undefined,
          });
        }
      }
      return item.id;
    },
    onDispatchFinish: (processingDraftId, res) => {
      if (!processingDraftId) return;
      const cmdMsgId = processingDraftToSelfCmdMsg.get(processingDraftId);
      processingDraftToSelfCmdMsg.delete(processingDraftId);
      if (res.ok && res.agentId) {
        store.attachProcessingAgent(processingDraftId, res.agentId);
        if (cmdMsgId) {
          selfCommandReactions.attachAgent(cmdMsgId, res.agentId);
        }
      } else if (!res.ok) {
        store.markFailed(processingDraftId, `唤醒 AI 失败: ${res.output}`);
        if (cmdMsgId) {
          void selfCommandReactions.clearOnFailure(cmdMsgId, resolvePaths(settings), settings.region);
        }
      }
    },
    shouldIgnoreReactionTrigger: (msgId, reactionType) =>
      selfCommandReactions.hasActive(msgId) ||
      selfCommandReactions.isPluginAddedReaction(msgId, reactionType),
    onPeerAiLoopDetected: async ({
      batch,
      consecutiveRounds,
      maxRounds,
      alreadySentLoopNotice,
      noticeText,
      matchedReasons,
      settings: curSettings,
      paths,
    }) => {
      const boundAgentId = getActiveBoundAgentId(batch.chatId);
      const existingAgentId =
        boundAgentId ||
        (curSettings.sessionMode === "shared"
          ? curSettings.targetAgentId
          : (chatRouter.getAgentIdForChat(batch.chatId) ?? ""));
      const latestMsg = batch.messages[batch.messages.length - 1];
      const preview = (latestMsg?.content || "").replace(/\s+/g, " ").trim().slice(0, 80);
      const senderLabel = latestMsg?.senderName || batch.chatName;

      // Also notify the peer in the Feishu chat once per uninterrupted pure-AI loop so both sides
      // know auto-reply is paused for human intervention (tagged with AI watermark so it won't reset
      // the loop counter or trigger another peer AI round).
      let peerNoticeStatus = alreadySentLoopNotice ? "（此前已在聊天框发送过人工介入提醒）" : "";
      if (!alreadySentLoopNotice) {
        try {
          const acct = readLocalAccountInfo(paths, curSettings.region);
          const effectiveReplyMode = resolveEffectiveReplyMode({
            dbPath: paths.dbPath,
            chatId: batch.chatId,
            chatType: batch.chatType,
            requestedMode: batch.recommendedReplyMode,
            anchor: batch.anchor,
          });
          const effectiveQuoteMsgId =
            batch.latestMsgId || (effectiveReplyMode === "quote" ? batch.anchor : "") || undefined;
          const mentions = curSettings.mentionSenderInGroup
            ? collectGroupMentions(
                { chatType: batch.chatType, messages: batch.messages },
                acct.userId,
              )
            : [];
          const sendRes = await sendLarkReply(paths, curSettings.region, {
            chatId: batch.chatId,
            text: noticeText,
            replyMode: effectiveReplyMode,
            anchor: effectiveReplyMode === "thread" ? (batch.anchor || undefined) : undefined,
            quoteMsgId: effectiveQuoteMsgId,
            mentions,
            aiWatermark: true,
          });
          if (sendRes.ok) {
            peerNoticeStatus = "（已在聊天框提醒对方需人工介入）";
          } else {
            console.warn(
              `[lark-inbox] failed to send peer AI loop notice to ${batch.chatName}: ${sendRes.output}`,
            );
            peerNoticeStatus = `（向对方发送提醒失败：${sendRes.output.slice(0, 60)}）`;
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          console.warn(`[lark-inbox] failed to send peer AI loop notice: ${errMsg}`);
          peerNoticeStatus = `（向对方发送提醒失败：${errMsg.slice(0, 60)}）`;
        }
      }

      const reasoning =
        maxRounds <= 0
          ? `检测到对方 AI 回复（${matchedReasons.join(", ") || "AI署名/水印"}），当前纯 AI 轮数上限为 0，已暂停自动回复，请人工介入确认。${peerNoticeStatus}`
          : `检测到纯 AI 连续交互已达 ${consecutiveRounds} 轮（上限 ${maxRounds} 轮），可能存在 AI 循环，已暂停自动回复，需要人工介入确认。${peerNoticeStatus}`;
      const handoffSummary =
        maxRounds <= 0
          ? `检测到对方 AI 回复，已暂停自动回复，需要人工介入确认。${peerNoticeStatus}最新消息：「${preview || "（空）"}」。手动回复或确认发送后将继续正常交互。`
          : `可能存在 AI 循环（纯 AI 连续来回已达 ${consecutiveRounds}/${maxRounds} 轮），已暂停自动回复，需要人工介入确认。${peerNoticeStatus}对方最新消息：「${preview || "（空）"}」。中间任意一方真人回复后将自动重置轮数限制。`;
      const { draft, merged } = store.upsertPending({
        chatId: batch.chatId,
        chatName: batch.chatName,
        chatType: batch.chatType,
        anchor: batch.anchor,
        latestMsgId: batch.latestMsgId,
        replyMode: batch.recommendedReplyMode,
        messages: batch.messages,
        draftText: "",
        reasoning,
        suggestedAction: "reply",
        decision: "need_human",
        confidence: "high",
        handoffSummary,
        needsOwnerFollowUp: true,
        agentId: existingAgentId,
      });
      scheduleBroadcast();
      await server.notifications
        .send({
          title: `疑似 AI 循环，需人工介入：${senderLabel}（${batch.chatName}）`,
          body: handoffSummary.slice(0, 220),
          key: `lark-ai-loop-${draft.id}${merged ? "" : `-v${draft.version}`}`,
          open: { type: "screen", screenId: "inbox", params: { draftId: draft.id, tab: "pending" } },
          data: { kind: "draft", draftId: draft.id, tab: "pending" },
        })
        .catch(() => {});
    },
    onOwnerManualReply: ({ chatId, anchor, parentId }) => {
      const res = store.dismissSupersededByOwnerReplyDetailed(chatId, anchor, parentId);
      if (res.cancelledProcessingAgentIds.length > 0) {
        cancelManagedBackgroundAgents(
          res.cancelledProcessingAgentIds,
          resolvePaths(settings),
          "主人已在飞书手动回复",
        );
      }
    },
    checkOwnerResponded: async ({ chatId, chatType, anchor, msgIds, latestIncomingTs, settings: curSettings, paths }) => {
      const acct = readLocalAccountInfo(paths, curSettings.region);
      if (existsSync(paths.dbPath) && latestIncomingTs > 0) {
        const manual = hasOwnerManualReplyAfter(paths.dbPath, {
          chatId,
          afterCreateTime: latestIncomingTs,
          myUserId: acct.userId,
          anchor,
          excludeMsgIds: msgIds,
        });
        if (manual.replied) {
          return {
            responded: true,
            reason: `主人已在飞书手动回复 (msgId=${manual.msgId ?? "?"})`,
          };
        }
      }
      if (msgIds.length > 0) {
        const reactRes = await pullSelfReactionsForMessages(paths, curSettings.region, msgIds, acct.userId);
        if (reactRes.ok) {
          const hit = msgIds.flatMap((mid) => reactRes.byMessageId[mid] ?? []).find(Boolean);
          if (hit) {
            return {
              responded: true,
              reason: `主人已在飞书贴表情回应 (${hit.reactionType}, msgId=${hit.messageId})`,
            };
          }
        }
      }
      return { responded: false };
    },
    dispatchToChat: async (input) => {
      const boundAgentId = getActiveBoundAgentId(input.chatId);
      const preKnownAgentId = input.isExternalIncoming
        ? boundAgentId ||
          (settings.sessionMode === "shared"
            ? settings.targetAgentId
            : (chatRouter.getAgentIdForChat(input.chatId) ?? ""))
        : "";
      const boundWasRunning =
        input.isExternalIncoming && boundAgentId
          ? await chatRouter.isAgentRunning(boundAgentId)
          : false;
      if (input.isExternalIncoming && preKnownAgentId && !boundWasRunning) {
        externalTurnGuard.mark(preKnownAgentId);
      }
      const res = await chatRouter.sendToChat({
        ...input,
        isBoundAgentStale: (agentId) => staleBoundAgentIds.has(agentId),
        onStaleBoundAgent: (_chatId, agentId, reason) => {
          markBoundAgentStale(agentId, reason);
        },
      });
      if (input.isExternalIncoming) {
        if (res.ok && res.agentId) {
          if (res.queuedBehindRunningTurn) {
            if (preKnownAgentId && !boundWasRunning) {
              externalTurnGuard.clear(preKnownAgentId);
            }
            externalTurnGuard.markQueued(res.agentId, 1 - (res.coalescedCount ?? 0));
          } else {
            externalTurnGuard.mark(res.agentId);
            if (preKnownAgentId && preKnownAgentId !== res.agentId) {
              externalTurnGuard.clear(preKnownAgentId);
            }
          }
        } else if (!res.ok && preKnownAgentId && !boundWasRunning) {
          externalTurnGuard.clear(preKnownAgentId);
        }
      }
      if (res.agentId) knownAssistantIds.add(res.agentId);
      scheduleBroadcast();
      return res;
    },
    onStatusChange: scheduleBroadcast,
  });

  const buildStatus = (): BridgeStatus => {
    const paths = resolvePaths(settings);
    const acct = readLocalAccountInfo(paths, settings.region);
    listener.refreshExternalStatus(paths, acct.authenticated);
    const listenerInfo = listener.getState();
    const metrics = bridge.getMetrics();
    return {
      enabled: settings.enabled,
      listenerState: listenerInfo.state,
      listenerDetail: listenerInfo.detail,
      authenticated: acct.authenticated,
      accountName: acct.accountName || bridge.getKnownNames()[0] || "",
      userId: acct.userId,
      region: acct.region,
      larkxDir: paths.larkxDir,
      larkxHome: paths.larkxHome,
      dbExists: existsSync(paths.dbPath),
      lastCursorId: metrics.lastCursorId,
      bufferedGroups: metrics.bufferedGroups,
      sessionMode: settings.sessionMode,
      activeChatSessions: chatRouter.activeSessionCount(),
      targetAgentId: settings.targetAgentId,
      lastPollAt: metrics.lastPollAt,
      lastError: metrics.lastError,
      pendingCount: store.pendingCount(),
    };
  };

  const buildSnapshot = (): InboxSnapshot => {
    const paths = resolvePaths(settings);
    const acct = readLocalAccountInfo(paths, settings.region);
    const metaCache = new Map<string, { chatName: string; chatType: InboxSnapshot["drafts"][number]["chatType"] } | null>();
    const enrichedDrafts = store.list().map((d) => {
      if (d.chatName && d.chatName !== d.chatId && d.chatType !== "unknown") {
        return d;
      }
      if (!metaCache.has(d.chatId)) {
        metaCache.set(
          d.chatId,
          resolveChatMetaFromDb(paths.dbPath, d.chatId, acct.userId) ??
            resolveCachedChatMeta(paths.entityLabelsPath, d.chatId),
        );
      }
      const meta = metaCache.get(d.chatId);
      if (!meta) return d;
      return {
        ...d,
        chatName: !d.chatName || d.chatName === d.chatId ? meta.chatName : d.chatName,
        chatType: d.chatType === "unknown" ? meta.chatType : d.chatType,
      };
    });
    const activeInquiries = inquiryStore.listActive().map((inq) => ({
      id: inq.id,
      originAgentId: inq.originAgentId,
      chatId: inq.chatId,
      chatName: inq.chatName,
      questionText: inq.questionText,
      ...(inq.topicText ? { topicText: inq.topicText } : {}),
      ...(inq.strictReplyMatch ? { strictReplyMatch: true } : {}),
      createdAt: inq.createdAt,
      expiresAt: inq.expiresAt,
      replyCount: inq.replyCount,
    }));
    return {
      drafts: enrichedDrafts,
      activeInquiries,
      staleBoundAgentIds: getActiveStaleBoundAgentIds(),
      autoAllowedGroupChatIds: [...pendingAutoAllowGroupIds].sort(),
      status: buildStatus(),
    };
  };

  const expirePendingDrafts = () => {
    const minutes = settings.pendingAutoIgnoreMinutes ?? 120;
    if (minutes <= 0) return;
    const expired = store.expireStalePending(minutes * 60_000);
    if (expired > 0) {
      console.log(
        `[lark-inbox] auto-ignored ${expired} pending draft(s) untouched for >= ${minutes}m`,
      );
    }
  };

  let lastOwnerReplyReconcileAt = 0;
  let lastOwnerReactionReconcileAt = 0;
  let reconcilingOwnerReplies = false;
  const reconcileOwnerRepliedPendingDrafts = async (force = false) => {
    if (reconcilingOwnerReplies) return;
    const activeDrafts = store.list().filter((d) => d.status === "pending" || d.status === "processing");
    if (activeDrafts.length === 0) return;
    const now = Date.now();
    if (!force && now - lastOwnerReplyReconcileAt < 4000) return;
    lastOwnerReplyReconcileAt = now;
    reconcilingOwnerReplies = true;

    try {
      const paths = resolvePaths(settings);
      const hasDb = existsSync(paths.dbPath);
      const acct = readLocalAccountInfo(paths, settings.region);

      let dismissed = 0;
      const cancelledAgents: string[] = [];
      const remainingAfterTextCheck: typeof activeDrafts = [];

      for (const d of activeDrafts) {
        if (d.isOutboundInquiry || d.isSelfCommand || processingDraftToSelfCmdMsg.has(d.id)) continue;
        if (hasDb) {
          const latestIncomingTs = d.messages.reduce((max, m) => Math.max(max, m.timestamp || 0), 0);
          const afterCreateTime = latestIncomingTs > 0 ? latestIncomingTs : Math.floor(d.createdAt / 1000);
          if (afterCreateTime > 0) {
            const check = hasOwnerManualReplyAfter(paths.dbPath, {
              chatId: d.chatId,
              afterCreateTime,
              myUserId: acct.userId,
              anchor: d.chatType === "topic_group" ? d.anchor : "",
              excludeMsgIds: d.messages.map((m) => m.msgId),
            });
            if (check.replied) {
              if (d.status === "processing" && d.agentId) {
                cancelledAgents.push(d.agentId);
              }
              store.markIgnored(d.id, "检测到你已在飞书手动回复，已自动忽略旧草稿");
              dismissed += 1;
              continue;
            }
          }
        }
        remainingAfterTextCheck.push(d);
      }

      // Batch-check owner emoji reactions on remaining active drafts (throttled to every 8s)
      if (
        remainingAfterTextCheck.length > 0 &&
        (force || now - lastOwnerReactionReconcileAt >= 8000)
      ) {
        lastOwnerReactionReconcileAt = now;
        const draftMsgIdsForReaction = (d: (typeof remainingAfterTextCheck)[number]) => {
          const incoming = d.messages
            .filter((m) => m.msgId && (!acct.userId || m.senderId !== acct.userId))
            .map((m) => m.msgId);
          return incoming.length > 0 ? incoming : d.latestMsgId && !d.messages.some((m) => m.senderId === acct.userId) ? [d.latestMsgId] : [];
        };
        const msgIdsToCheck = [
          ...new Set(remainingAfterTextCheck.flatMap((d) => draftMsgIdsForReaction(d))),
        ];
        if (msgIdsToCheck.length > 0) {
          const reactRes = await pullSelfReactionsForMessages(
            paths,
            settings.region,
            msgIdsToCheck,
            acct.userId,
          );
          if (reactRes.ok) {
            for (const d of remainingAfterTextCheck) {
              const draftMsgIds = draftMsgIdsForReaction(d);
              const hit = draftMsgIds
                .flatMap((mid) => reactRes.byMessageId[mid] ?? [])
                .find(Boolean);
              if (hit) {
                if (d.status === "processing" && d.agentId) {
                  cancelledAgents.push(d.agentId);
                }
                store.markIgnored(
                  d.id,
                  `检测到你已在飞书贴表情回应（${hit.reactionType}），已自动忽略旧草稿`,
                );
                dismissed += 1;
              }
            }
          }
        }
      }

      if (cancelledAgents.length > 0) {
        cancelManagedBackgroundAgents(cancelledAgents, paths, "轮询检测到主人已在飞书手动回复或贴表情");
      }
      if (dismissed > 0) {
        console.log(
          `[lark-inbox] auto-ignored ${dismissed} active draft(s) superseded by owner manual reply/reaction`,
        );
      }
    } finally {
      reconcilingOwnerReplies = false;
    }
  };

  const syncRuntimeWithSettings = () => {
    const paths = resolvePaths(settings);
    store.setStatePath(paths.statePath);
    expirePendingDrafts();
    void reconcileOwnerRepliedPendingDrafts(true);
    chatRouter.setMapPath(paths.chatAgentsPath);
    inquiryStore.setStorePath(paths.inquiriesPath);
    sessionAffinity.setStorePath(paths.sessionAffinityPath);
    reconcilePendingAutoAllowGroups();
    const acct = readLocalAccountInfo(paths, settings.region);
    if (settings.enabled && settings.autoManageListener) {
      listener.start(paths, settings.region, acct.authenticated);
    } else if (!settings.autoManageListener || !settings.enabled) {
      void listener.stop();
    }
    scheduleBroadcast();
  };

  const unsubscribeStore = store.subscribe(scheduleBroadcast);
  const unsubscribeInquiries = inquiryStore.subscribe(scheduleBroadcast);

  void settingsHandle.read().then((state) => {
    if (state.status === "ready") {
      settings = state.values;
    }
    syncRuntimeWithSettings();
  });

  const unsubscribeSettings = settingsHandle.subscribe((state) => {
    if (state.status === "ready") {
      settings = state.values;
      syncRuntimeWithSettings();
    }
  });

  const pollTimer = setInterval(() => {
    expirePendingDrafts();
    inquiryStore.pruneAndNotifyIfChanged();
    void reconcileOwnerRepliedPendingDrafts(false);
    if (!settings.enabled) return;
    const paths = resolvePaths(settings);
    const acct = readLocalAccountInfo(paths, settings.region);
    if (settings.autoManageListener && acct.authenticated) {
      const current = listener.getState().state;
      if (current === "unauthenticated" || current === "stopped") {
        listener.start(paths, settings.region, true);
      }
    }
    void bridge.pollOnce(false);
  }, 1500);

  const larkTools = createLarkAgentTools({
    server,
    getSettings: () => getEffectiveSettings(),
    store,
    bridge,
    inquiryStore,
    chatRouter,
    resolveProjectId: (wsId) => resolveProjectIdForWorkspace(wsId),
    isExternalIncomingTurn: (agentId) => externalTurnGuard.isActive(agentId),
    onOutboundChatSent: ({ agentId, chatId, chatName, topic }) => {
      if (!isForegroundAffinityEligibleAgent(agentId)) return;
      sessionAffinity.recordInteraction({
        chatId,
        chatName,
        agentId,
        source: "outbound",
        topic,
      });
    },
    onChatRead: ({ agentId, chatId, chatName }) => {
      if (!isForegroundAffinityEligibleAgent(agentId)) return;
      const list = (agentRecentReadChats.get(agentId) ?? []).filter((r) => r.chatId !== chatId);
      list.unshift({ chatId, chatName, at: Date.now() });
      agentRecentReadChats.set(agentId, list.slice(0, 6));
    },
    onSelfCommandDone: async ({ groupKey, selfCommandMsgId }) => {
      const paths = resolvePaths(settings);
      if (selfCommandMsgId) {
        await selfCommandReactions.markDoneByMsgId(selfCommandMsgId, paths, settings.region);
      } else if (groupKey) {
        await selfCommandReactions.markDoneByGroupKey(groupKey, paths, settings.region);
      }
    },
  });

  const removeTurnBeforeHook = server.addHook("agent.turn.before", async (event) => {
    const promoted = externalTurnGuard.promoteQueued(event.agent.id);
    if (!promoted) return;
    const livePaseo = chatRouter.getPaseo();
    if (!livePaseo) return;
    try {
      const tl = await livePaseo.agents
        .ref(event.agent.id)
        .timeline.refetch({ direction: "tail", limit: 6 });
      const entries = tl?.entries ?? [];
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const item = (entries[i] as { item?: { type?: string; text?: string } }).item;
        if (item?.type === "user_message") {
          if (!isExternalFeishuHandoffPrompt(item.text ?? "")) {
            externalTurnGuard.clear(event.agent.id);
          }
          break;
        }
      }
    } catch {
      // Fail closed (keep guard active) if timeline check fails
    }
  });

  const removeTurnAfterHook = server.addHook("agent.turn.after", async (event) => {
    externalTurnGuard.clear(event.agent.id);
    const paths = resolvePaths(settings);
    await selfCommandReactions.markDoneByAgentId(event.agent.id, paths, settings.region);
  });
  const generalLarkTools = larkTools.filter((t) => GENERAL_LARK_TOOL_NAMES.has(t.name));

  const matchesSafeLarkToolName = (candidate: string): boolean => {
    if (SAFE_LARK_TOOL_NAMES.has(candidate)) return true;
    for (const safeName of SAFE_LARK_TOOL_NAMES) {
      if (candidate === `mcp_paseo_${safeName}`) return true;
      if (candidate.endsWith(`__${safeName}`) || candidate.endsWith(`/${safeName}`)) return true;
    }
    return false;
  };

  const extractAcpToolCallName = (metadata: unknown): string | null => {
    if (!metadata || typeof metadata !== "object") return null;
    const rawRequest = (metadata as Record<string, unknown>).rawRequest;
    if (!rawRequest || typeof rawRequest !== "object") return null;
    const toolCall = (rawRequest as Record<string, unknown>).toolCall;
    if (!toolCall || typeof toolCall !== "object") return null;
    const toolName = (toolCall as Record<string, unknown>).name;
    return typeof toolName === "string" && toolName.trim() ? toolName.trim() : null;
  };

  const isSafeLarkToolPermission = (
    name: string,
    description?: string,
    title?: string,
    metadata?: unknown,
  ): boolean => {
    if (matchesSafeLarkToolName(name)) return true;
    const acpToolName = extractAcpToolCallName(metadata);
    if (acpToolName && matchesSafeLarkToolName(acpToolName)) return true;
    if (name === "other" && title) {
      const match = title.match(/^Run (mcp_paseo_[a-z0-9_]+)(?:\b|$)/);
      if (match && matchesSafeLarkToolName(match[1])) return true;
    }
    if (name === "CodexMcpElicitation" && description) {
      const match = description.match(/paseo MCP server to run tool "([a-z0-9_]+)"/i);
      if (match && SAFE_LARK_TOOL_NAMES.has(match[1])) return true;
    }
    return false;
  };

  const removeArchiveAfterHook = server.addHook("agent.archive.after", async (event) => {
    markBoundAgentStale(event.agent.id, "agent.archive.after");
    sessionAffinity.removeAgent(event.agent.id);
  });

  const removePermissionHook = server.addHook("agent.permission.before", async (event, context) => {
    chatRouter.attachPaseo(context.paseo);
    if (
      !isSafeLarkToolPermission(
        event.request.name,
        event.request.description,
        event.request.title,
        event.request.metadata,
      )
    ) {
      const isBoundChatAgent = isBoundForegroundAgent(event.agent.id);
      const isAssistant =
        (settings.targetAgentId && event.agent.id === settings.targetAgentId) ||
        chatRouter.isKnownAgent(event.agent.id) ||
        knownAssistantIds.has(event.agent.id) ||
        isBoundChatAgent;
      if (isAssistant) {
        const reqLabel =
          extractAcpToolCallName(event.request.metadata) ||
          event.request.title ||
          event.request.name;
        console.warn(
          `[lark-inbox] assistant ${event.agent.id} (${event.agent.title || "unknown"}) waiting for manual permission: ${reqLabel}`,
        );
        await server.notifications
          .send({
            title: `飞书助手等待授权：${event.agent.title || event.agent.id.slice(0, 8)}`,
            body: `请求执行 ${reqLabel}，点击查看并确认，否则该会话会暂停生成草稿`,
            key: `lark-perm-${event.agent.id}-${event.request.id}`,
            open: { type: "agent", agentId: event.agent.id },
          })
          .catch(() => {});
      }
      return;
    }
    try {
      await context.paseo.agents.ref(event.agent.id).respondToPermission({
        requestId: event.request.id,
        response: { behavior: "allow" },
      });
    } catch (err) {
      console.warn("[lark-inbox] auto-approve safe tool failed:", err);
    }
  });

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, context) => {
    chatRouter.attachPaseo(context.paseo);
    const existingPrompt = Array.isArray(request.appendSystemPrompt)
      ? request.appendSystemPrompt
      : [];
    const isBoundChatAgent = isBoundForegroundAgent(request.agentId);
    const isAssistant =
      (settings.targetAgentId && request.agentId === settings.targetAgentId) ||
      chatRouter.isKnownAgent(request.agentId) ||
      isBoundChatAgent ||
      request.labels["lark-inbox/assistant"] === "true";

    if (isAssistant) {
      knownAssistantIds.add(request.agentId);
      return {
        ...request,
        tools: [...request.tools, ...larkTools],
        appendSystemPrompt: [...existingPrompt, buildAssistantSystemPrompt(settings)],
      };
    }

    // Inject lightweight Feishu search/read/ask tools into all ordinary Paseo sessions too,
    // including any Feishu chats bound to this project/workspace/cwd so "发到群里" resolves automatically.
    const paths = resolvePaths(settings);
    const acct = readLocalAccountInfo(paths, settings.region);
    const projectId = await resolveProjectIdForWorkspace(request.workspaceId, context.paseo);
    const boundChats = resolveChatsBoundToAgent(
      settings,
      {
        agentId: request.agentId,
        workspaceId: request.workspaceId,
        projectId,
        cwd: request.cwd,
      },
      (cid) =>
        resolveChatMetaFromDb(paths.dbPath, cid, acct.userId) ??
        resolveCachedChatMeta(paths.entityLabelsPath, cid),
    );
    return {
      ...request,
      tools: [...request.tools, ...generalLarkTools],
      appendSystemPrompt: [...existingPrompt, buildGeneralAgentLarkHint(boundChats)],
    };
  });

  server.handle(getSnapshotRpc, async (_input, { paseo }) => {
    chatRouter.attachPaseo(paseo);
    expirePendingDrafts();
    void reconcileOwnerRepliedPendingDrafts(true);
    return buildSnapshot();
  });

  server.handle(getChatMessagesRpc, async ({ chatId, limit, beforeCreateTime, beforeId }, { paseo }) => {
    chatRouter.attachPaseo(paseo);
    const paths = resolvePaths(settings);
    const acct = readLocalAccountInfo(paths, settings.region);
    const knownNames = new Set([
      ...acct.names,
      ...bridge.getKnownNames(),
      ...parseCsvList(settings.myDisplayNames),
    ]);
    const res = readChatTimeline(paths.dbPath, chatId, {
      limit,
      beforeCreateTime,
      beforeId,
      myUserId: acct.userId,
      myNames: knownNames,
      ignoreAtAll: settings.ignoreAtAll,
    });
    return {
      chatId,
      hasMore: res.hasMore,
      messages: res.messages,
    };
  });

  server.handle(
    searchEntitiesRpc,
    async ({ kind, chatTypeFilter, query, online, limit, resolveIds }, { paseo }) => {
      chatRouter.attachPaseo(paseo);
      const paths = resolvePaths(settings);
      const acct = readLocalAccountInfo(paths, settings.region);
      const items: EntitySearchItem[] = [];
      const seen = new Set<string>();
      let onlineError: string | null = null;

      const chatTypeBadge = (ct: string): string => {
        if (ct === "p2p") return "私聊";
        if (ct === "group") return "群聊";
        if (ct === "topic_group") return "话题群";
        return "会话";
      };

      if (kind === "chat") {
        const local = searchLocalChatsDetailed(paths.dbPath, query, {
          myUserId: acct.userId,
          limit,
          chatTypeFilter,
        });
        for (const c of local) {
          if (seen.has(c.chatId)) continue;
          seen.add(c.chatId);
          items.push({
            id: c.chatId,
            label: c.name,
            subtitle: `ID: ${c.chatId}`,
            badge: chatTypeBadge(c.chatType),
            source: "local",
          });
        }
        const cached = searchCachedChats(paths.entityLabelsPath, query, {
          limit,
          chatTypeFilter,
        });
        for (const c of cached) {
          if (seen.has(c.chatId)) continue;
          seen.add(c.chatId);
          items.push({
            id: c.chatId,
            label: c.name,
            subtitle: `ID: ${c.chatId}`,
            badge: chatTypeBadge(c.chatType),
            source: "local",
          });
        }
      } else {
        const local = searchLocalSenders(paths.dbPath, query, {
          myUserId: acct.userId,
          limit,
        });
        for (const s of local) {
          if (seen.has(s.senderId)) continue;
          seen.add(s.senderId);
          items.push({
            id: s.senderId,
            label: s.name || s.senderId,
            subtitle: s.recentChatName ? `${s.recentChatName} · ID: ${s.senderId}` : `ID: ${s.senderId}`,
            badge: "本地联系人",
            source: "local",
          });
        }
        const cached = searchCachedSenders(paths.entityLabelsPath, query, limit);
        for (const s of cached) {
          if (seen.has(s.senderId)) continue;
          seen.add(s.senderId);
          items.push({
            id: s.senderId,
            label: s.name,
            subtitle: `ID: ${s.senderId}`,
            badge: "本地联系人",
            source: "local",
          });
        }
      }

      if (online && query.trim()) {
        const onlineRes = await searchLarkOnline(paths, settings.region, query.trim());
        if (!onlineRes.ok) {
          onlineError = onlineRes.output || "联网搜索飞书失败";
        } else {
          const parsed = parseLarkOnlineSearchOutput(onlineRes.output);
          const cachedChatUpdates: Array<{ chatId: string; chatName: string; chatType: "group" | "p2p" }> = [];
          const cachedSenderUpdates: Array<{ senderId: string; name: string; p2pChatId?: string }> = [];
          let resolvedOnlineUsers = 0;

          for (const entry of parsed) {
            if (entry.type === "group") {
              cachedChatUpdates.push({ chatId: entry.id, chatName: entry.title, chatType: "group" });
              if (kind === "chat" && chatTypeFilter !== "p2p" && items.length < limit && !seen.has(entry.id)) {
                seen.add(entry.id);
                items.push({
                  id: entry.id,
                  label: entry.title,
                  subtitle: entry.summary ? `${entry.summary} · ID: ${entry.id}` : `ID: ${entry.id}`,
                  badge: "群聊 · 在线",
                  source: "online",
                });
              }
            } else if (entry.type === "user") {
              let p2pChatId =
                findP2pChatIdBySenderId(paths.dbPath, entry.id) ??
                findCachedP2pChatIdBySenderId(paths.entityLabelsPath, entry.id);
              if (
                kind === "chat" &&
                chatTypeFilter !== "group" &&
                !p2pChatId &&
                items.length < limit &&
                resolvedOnlineUsers < 3
              ) {
                resolvedOnlineUsers += 1;
                p2pChatId = await resolveP2pChatIdOnline(paths, settings.region, entry.id);
              }
              cachedSenderUpdates.push({
                senderId: entry.id,
                name: entry.title,
                ...(p2pChatId ? { p2pChatId } : {}),
              });
              if (p2pChatId) {
                cachedChatUpdates.push({
                  chatId: p2pChatId,
                  chatName: entry.title,
                  chatType: "p2p",
                });
              }
              if (kind === "chat" && chatTypeFilter !== "group" && p2pChatId && items.length < limit && !seen.has(p2pChatId)) {
                seen.add(p2pChatId);
                items.push({
                  id: p2pChatId,
                  label: entry.title,
                  subtitle: entry.summary
                    ? `${entry.summary} · 会话 ID: ${p2pChatId}`
                    : `会话 ID: ${p2pChatId}`,
                  badge: "私聊 · 在线匹配",
                  source: "online",
                });
              } else if (kind === "sender" && items.length < limit && !seen.has(entry.id)) {
                seen.add(entry.id);
                items.push({
                  id: entry.id,
                  label: entry.title,
                  subtitle: entry.summary ? `${entry.summary} · ID: ${entry.id}` : `ID: ${entry.id}`,
                  badge: "飞书通讯录",
                  source: "online",
                });
              }
            }
          }
          if (cachedChatUpdates.length > 0) {
            upsertCachedChats(paths.entityLabelsPath, cachedChatUpdates);
          }
          if (cachedSenderUpdates.length > 0) {
            upsertCachedSenders(paths.entityLabelsPath, cachedSenderUpdates);
          }
        }
      }

    const resolvedLabels = resolveLocalEntityLabels(paths.dbPath, kind, resolveIds, acct.userId);
    for (const item of items) {
      if (resolveIds.includes(item.id) && !resolvedLabels[item.id]) {
        resolvedLabels[item.id] = item.label;
      }
    }

    const missingAfterLocal = resolveIds.filter((id) => !resolvedLabels[id]);
    if (missingAfterLocal.length > 0) {
      const cachedLabels = resolveCachedEntityLabels(
        paths.entityLabelsPath,
        kind,
        missingAfterLocal,
      );
      Object.assign(resolvedLabels, cachedLabels);
    }

    const missingAfterCache = filterIdsEligibleForOnlineLookup(
      kind,
      resolveIds.filter((id) => !resolvedLabels[id]),
    );
    if (missingAfterCache.length > 0) {
      if (kind === "chat") {
        const fetched = await queryChatMetaBatch(paths, settings.region, missingAfterCache);
        const toCache: Array<{ chatId: string; chatName: string; chatType: "p2p" | "group" | "topic_group" | "unknown" }> = [];
        const misses: string[] = [];
        for (const cid of missingAfterCache) {
          const hit = fetched[cid];
          if (hit?.chatName && hit.chatName !== cid) {
            resolvedLabels[cid] = hit.chatName;
            toCache.push({ chatId: cid, chatName: hit.chatName, chatType: hit.chatType });
          } else {
            misses.push(cid);
          }
        }
        if (toCache.length > 0) {
          upsertCachedChats(paths.entityLabelsPath, toCache);
        }
        if (misses.length > 0) {
          markOnlineLookupMisses("chat", misses);
        }
      } else {
        const fetched = await querySenderNamesBatch(paths, settings.region, missingAfterCache);
        const toCache: Array<{ senderId: string; name: string }> = [];
        const misses: string[] = [];
        for (const sid of missingAfterCache) {
          const name = fetched[sid];
          if (name && name !== sid) {
            resolvedLabels[sid] = name;
            toCache.push({ senderId: sid, name });
          } else {
            misses.push(sid);
          }
        }
        if (toCache.length > 0) {
          upsertCachedSenders(paths.entityLabelsPath, toCache);
        }
        if (misses.length > 0) {
          markOnlineLookupMisses("sender", misses);
        }
      }
    }

    return {
      items: items.slice(0, limit),
      resolvedLabels,
      onlineError,
    };
  });

  server.handle(inboxWatch, (_input, context) => {
    chatRouter.attachPaseo(context.paseo);
    expirePendingDrafts();
    void reconcileOwnerRepliedPendingDrafts(true);
    const pushSnapshot = (snap: InboxSnapshot) => {
      if (context.signal.aborted) return;
      void context.push(snap);
    };
    snapshotSubscribers.add(pushSnapshot);
    pushSnapshot(buildSnapshot());
    context.signal.addEventListener(
      "abort",
      () => {
        snapshotSubscribers.delete(pushSnapshot);
      },
      { once: true },
    );
  });

  const executeApproveDraft = async ({
    id,
    draftText,
    replyMode,
    mentionSender,
  }: {
    id: string;
    draftText: string;
    replyMode?: "direct" | "quote" | "thread";
    mentionSender?: boolean;
  }) => {
    const existing = store.getById(id);
    if (!existing) {
      return { ok: false, draft: null, error: "草稿不存在或已被删除" };
    }
    const hasText = draftText.trim().length > 0;
    const images = existing.images ?? [];
    const files = existing.files ?? [];
    const forwardMsgIds = existing.forwardMsgIds ?? [];
    if (!hasText && images.length === 0 && files.length === 0 && forwardMsgIds.length === 0) {
      return { ok: false, draft: existing, error: "消息正文与附件不能同时为空" };
    }
    const paths = resolvePaths(settings);
    const requestedMode = replyMode ?? existing.replyMode;
    const finalMode = resolveEffectiveReplyMode({
      dbPath: paths.dbPath,
      chatId: existing.chatId,
      chatType: existing.chatType,
      requestedMode,
      anchor: existing.anchor,
    });
    const shouldMention = mentionSender ?? settings.mentionSenderInGroup;
    const acct = readLocalAccountInfo(paths, settings.region);
    const mentions = shouldMention ? collectGroupMentions(existing, acct.userId) : [];

    const allSentMsgIds: string[] = [];
    const outputParts: string[] = [];

    if (forwardMsgIds.length > 0) {
      const fwdRes = await forwardLarkMessages(paths, settings.region, {
        chatId: existing.chatId,
        msgIds: forwardMsgIds,
        merge: Boolean(existing.forwardMerge),
      });
      if (!fwdRes.ok) {
        const failed = store.markFailed(id, fwdRes.output);
        return { ok: false, draft: failed, error: fwdRes.output };
      }
      const ids = fwdRes.msgIds && fwdRes.msgIds.length > 0 ? fwdRes.msgIds : fwdRes.msgId ? [fwdRes.msgId] : [];
      allSentMsgIds.push(...ids);
      if (fwdRes.output) outputParts.push(fwdRes.output);
    }

    if (hasText || images.length > 0 || files.length > 0) {
      const sendRes = await sendLarkReply(paths, settings.region, {
        chatId: existing.chatId,
        text: draftText,
        ...(existing.markdown !== undefined ? { markdown: existing.markdown } : {}),
        ...(images.length > 0 ? { images } : {}),
        ...(files.length > 0 ? { files } : {}),
        replyMode: finalMode,
        anchor: finalMode === "thread" ? (existing.anchor || undefined) : undefined,
        quoteMsgId: existing.latestMsgId || (finalMode === "quote" ? existing.anchor : "") || undefined,
        mentions,
      });

      if (!sendRes.ok) {
        const failed = store.markFailed(id, sendRes.output);
        return { ok: false, draft: failed, error: sendRes.output };
      }
      const ids = sendRes.msgIds && sendRes.msgIds.length > 0 ? sendRes.msgIds : sendRes.msgId ? [sendRes.msgId] : [];
      allSentMsgIds.push(...ids);
      if (sendRes.output) outputParts.push(sendRes.output);
    }

    const uniqueSentMsgIds = [...new Set(allSentMsgIds.filter(Boolean))];
    const updated = store.markSent(id, {
      draftText,
      replyMode: finalMode,
      sentResult: outputParts.join("\n") || "OK",
      autoReplied: false,
    });
    if (existing.isOutboundInquiry && existing.originAgentId) {
      inquiryStore.register({
        originAgentId: existing.originAgentId,
        chatId: existing.chatId,
        chatName: existing.chatName,
        chatType: existing.chatType,
        anchor: existing.anchor,
        sentMsgId: uniqueSentMsgIds[0] ?? "",
        sentMsgIds: uniqueSentMsgIds,
        questionText: formatOutboundContentSummary({
          text: draftText,
          images,
          files,
          forwardMsgIds,
          forwardMerge: existing.forwardMerge,
        }),
        draftId: existing.id,
      });
    }
    return { ok: true, draft: updated, error: null };
  };

  const executeReactDraft = async ({
    id,
    reactionType,
    msgId,
  }: {
    id: string;
    reactionType: LarkReactionType;
    msgId?: string;
  }) => {
    const existing = store.getById(id);
    if (!existing) {
      return { ok: false, draft: null, error: "草稿不存在或已被删除" };
    }
    const targetMsgId =
      msgId?.trim() ||
      existing.latestMsgId ||
      existing.messages[existing.messages.length - 1]?.msgId ||
      "";
    if (!targetMsgId) {
      return { ok: false, draft: existing, error: "未找到可回应的原消息 msg_id" };
    }
    const paths = resolvePaths(settings);
    const reactRes = await addLarkReaction(paths, settings.region, targetMsgId, reactionType);
    if (!reactRes.ok) {
      const failed = store.markFailed(id, `贴表情失败: ${reactRes.output}`);
      return { ok: false, draft: failed, error: reactRes.output };
    }
    const label = formatReactionLabel(reactionType);
    const updated = store.markSent(id, {
      draftText: `[表情回应] ${label}`,
      sentResult: `已贴表情 ${label}`,
      autoReplied: false,
    });
    return { ok: true, draft: updated, error: null };
  };

  const executeIgnoreDraft = async ({ id, reason }: { id: string; reason?: string }) => {
    const existing = store.getById(id);
    const wasProcessingAgentId =
      existing?.status === "processing" && existing.agentId ? existing.agentId : "";
    const updated = store.markIgnored(id, reason);
    if (wasProcessingAgentId) {
      cancelManagedBackgroundAgents(
        [wasProcessingAgentId],
        resolvePaths(settings),
        reason || "主人在收件箱/看板手动取消了本次排查",
      );
    }
    return { ok: Boolean(updated), draft: updated };
  };

  const executeReviseDraft = async ({ id, instruction }: { id: string; instruction: string }) => {
    const existing = store.getById(id);
    if (!existing) {
      return { ok: false, error: "草稿不存在" };
    }
    const paths = resolvePaths(settings);
    const prompt = [
      `主人对飞书会话「${existing.chatName}」(chat_id=${existing.chatId}, anchor=${existing.anchor || "无"}) 的回复草稿提出了修改意见：`,
      "",
      `> ${instruction}`,
      "",
      `当前草稿内容：\n${existing.draftText}`,
      "",
      `语气与风格要求：\n${buildReplyStyleGuidance(settings)}`,
      "",
      `请按主人的要求以第一视角重写回复（飞书日常口语、纯文本、极简清晰、禁止大段文字：常规 1~2 句、复杂问题不超过 3~4 句短话换行，去 AI 味，不要 Markdown 加粗/分点报告/客服套话），并调用 \`lark_upsert_draft\` 更新该草稿（chatId="${existing.chatId}", anchor="${existing.anchor}", replyMode="${existing.replyMode}"）。严禁直接发送飞书消息。`,
    ].join("\n");

    const res = await chatRouter.sendToChat({
      chatId: existing.chatId,
      chatName: existing.chatName,
      prompt,
      settings,
      paths,
    });
    if (res.agentId) knownAssistantIds.add(res.agentId);
    if (res.ok) scheduleBroadcast();
    return { ok: res.ok, error: res.ok ? null : res.output };
  };

  const executeDeleteDraft = ({ id }: { id: string }) => ({
    ok: store.deleteById(id),
  });

  const executeUntrackInquiry = ({ chatId, inquiryId }: { chatId: string; inquiryId?: string }) => {
    if (inquiryId) {
      const removed = inquiryStore.remove(inquiryId);
      return { ok: true, removedCount: removed ? 1 : 0 };
    }
    const removedCount = inquiryStore.removeByChat(chatId);
    return { ok: true, removedCount };
  };

  server.handle(approveDraftRpc, async (input) => executeApproveDraft(input));

  server.handle(reactDraftRpc, async (input) => executeReactDraft(input));

  server.handle(ignoreDraftRpc, async (input) => executeIgnoreDraft(input));

  server.handle(reviseDraftRpc, async (input, { paseo }) => {
    chatRouter.attachPaseo(paseo);
    return executeReviseDraft(input);
  });

  server.handle(deleteDraftRpc, async (input) => executeDeleteDraft(input));

  server.handle(controlListenerRpc, async ({ action }) => {
    const paths = resolvePaths(settings);
    const acct = readLocalAccountInfo(paths, settings.region);
    if (action === "start_listener") {
      listener.start(paths, settings.region, acct.authenticated);
      return { ok: true, message: "已触发启动监听", status: buildStatus() };
    }
    if (action === "stop_listener") {
      await listener.stop();
      return { ok: true, message: "已停止插件托管监听", status: buildStatus() };
    }
    if (action === "restart_listener") {
      await listener.stop();
      listener.start(paths, settings.region, acct.authenticated);
      return { ok: true, message: "已重启监听", status: buildStatus() };
    }
    if (action === "poll_now") {
      await bridge.pollOnce(true);
      return { ok: true, message: "已立即轮询并冲刷缓冲", status: buildStatus() };
    }
    bridge.resetCursor();
    await bridge.pollOnce(false);
    return { ok: true, message: "已重置游标到最新消息", status: buildStatus() };
  });

  server.handle(listAgentsRpc, async (_input, { paseo }) => {
    chatRouter.attachPaseo(paseo);
    const res = await paseo.agents.list();
    return {
      agents: res.entries
        .map((entry) => entry.agent)
        .filter((a) => !a.background && !a.archivedAt)
        .map((a) => ({
          id: a.id,
          title: a.title || a.id.slice(0, 8),
          provider: a.provider,
          cwd: a.cwd,
          status: a.status,
        })),
    };
  });

  server.handle(listWorkspacesRpc, async (_input, { paseo }) => {
    chatRouter.attachPaseo(paseo);
    try {
      const res = await paseo.workspaces.list();
      const workspaces = (res.entries ?? [])
        .filter((w) => !w.internal && !w.background && !w.archivingAt)
        .map((w) => {
          if (w.id && w.projectId) {
            workspaceProjectCache.set(w.id, w.projectId);
          }
          return {
            id: w.id,
            name: (w.title || w.name || w.projectDisplayName || w.id).trim(),
            cwd: w.workspaceDirectory || w.projectRootPath || "",
            branch: w.worktreeSlug || "",
            status: w.status || "done",
          };
        });
      return { workspaces };
    } catch {
      return { workspaces: [] };
    }
  });

  server.handle(listProjectsRpc, async (_input, { paseo }) => {
    chatRouter.attachPaseo(paseo);
    const projects: Array<{ id: string; name: string; cwd: string; kind: string }> = [];
    const seenIds = new Set<string>();
    const seenCwds = new Set<string>();

    const pushProject = (id: string, name: string, cwd: string, kind: string) => {
      const normId = id.trim();
      const normCwd = cwd.trim();
      if (!normId && !normCwd) return;
      if ((normId && seenIds.has(normId)) || (normCwd && seenCwds.has(normCwd))) return;
      if (normId) seenIds.add(normId);
      if (normCwd) seenCwds.add(normCwd);
      projects.push({
        id: normId || normCwd,
        name: name.trim() || normCwd.split("/").filter(Boolean).pop() || normId,
        cwd: normCwd,
        kind: kind || "directory",
      });
    };

    try {
      const res = await paseo.projects.list();
      for (const p of res.projects ?? []) {
        pushProject(
          p.projectId,
          p.projectCustomName || p.projectDisplayName || p.projectRootPath,
          p.projectRootPath,
          p.projectKind,
        );
      }
    } catch {
      // Fall back to deriving unique projects from workspaces below
    }

    if (projects.length === 0) {
      try {
        const wsRes = await paseo.workspaces.list();
        for (const w of wsRes.entries ?? []) {
          if (w.internal || w.background || w.archivingAt) continue;
          if (w.id && w.projectId) {
            workspaceProjectCache.set(w.id, w.projectId);
          }
          const rootCwd = w.projectRootPath || w.workspaceDirectory || "";
          pushProject(
            w.projectId || rootCwd,
            w.projectDisplayName || rootCwd.split("/").filter(Boolean).pop() || w.id,
            rootCwd,
            w.projectKind || "directory",
          );
        }
      } catch {
        // ignore
      }
    }

    return { projects };
  });

  server.handle(listProviderModelsRpc, async (_input, { paseo }) => {
    chatRouter.attachPaseo(paseo);
    const snap = await paseo.providers.snapshot();
    const availableEntries = (snap.entries ?? []).filter(
      (e) => (e.status === "ready" || (e.status as string) === "available") && e.enabled !== false,
    );
    const providers = await Promise.all(
      availableEntries.map(async (entry) => {
        let rawModels = entry.models ?? [];
        if (rawModels.length === 0) {
          try {
            const res = await paseo.providers.listModels(entry.provider);
            rawModels = res.models ?? [];
          } catch {
            rawModels = [];
          }
        }
        return {
          id: entry.provider,
          label: entry.label || entry.provider,
          models: rawModels.map((m) => ({
            id: m.id,
            label: m.label || m.id,
            isDefault: Boolean(m.isDefault),
          })),
        };
      }),
    );
    return { providers };
  });

  server.handle(ensureAgentRpc, async (input, { paseo }) => {
    chatRouter.attachPaseo(paseo);
    try {
      const rawProvider = input.provider?.trim() || settings.defaultProvider || "codex";
      const resolvedProvider = await resolveFullProvider(paseo, rawProvider);
      if (!resolvedProvider.includes("/")) {
        return {
          ok: false,
          agentId: null,
          provider: null,
          error: `Provider "${rawProvider}" 没有可用模型，请在设置中选择具体模型`,
        };
      }

      const cwdCheck = resolveValidCwd(input.cwd?.trim() || settings.defaultWorkspaceCwd || "");
      if (!cwdCheck.ok) {
        return {
          ok: false,
          agentId: null,
          provider: null,
          error: cwdCheck.error,
        };
      }
      const cwd = cwdCheck.cwd;

      // In per-chat mode, sessions are lazy-created per person/group on incoming message;
      // only validate provider & cwd here unless forceNew was explicitly requested.
      if (settings.sessionMode !== "shared" && !input.forceNew) {
        return {
          ok: true,
          agentId: settings.targetAgentId || null,
          provider: resolvedProvider,
          error: null,
        };
      }

      const desiredModeId = await resolveModeIdForProvider(
        paseo,
        resolvedProvider,
        settings.defaultPermissionMode,
      );
      const desiredThinking = await resolveThinkingForModel(
        paseo,
        resolvedProvider,
        settings.defaultThinkingOptionId,
      );

      const res = await paseo.agents.list();
      const sharedAssistantAgents = res.entries
        .map((entry) => entry.agent)
        .filter(
          (a) =>
            !a.archivedAt &&
            a.labels["lark-inbox/assistant"] === "true" &&
            !a.labels["lark-inbox/chat-id"],
        );

      const matching = sharedAssistantAgents.find((a) => {
        const full = a.model ? `${a.provider}/${a.model}` : a.provider;
        const normalizedAgentCwd = expandHome(a.cwd);
        const modeMatches = !desiredModeId || a.currentModeId === desiredModeId;
        const thinkingMatches = !desiredThinking || a.thinkingOptionId === desiredThinking;
        return full === resolvedProvider && normalizedAgentCwd === cwd && modeMatches && thinkingMatches;
      });
      if (matching && !input.forceNew) {
        knownAssistantIds.add(matching.id);
        settings = { ...settings, targetAgentId: matching.id, defaultProvider: resolvedProvider };
        scheduleBroadcast();
        return {
          ok: true,
          agentId: matching.id,
          provider: resolvedProvider,
          error: null,
        };
      }

      const created = await paseo.agents.create({
        cwd,
        title: "飞书消息助手",
        config: {
          provider: resolvedProvider,
          ...(desiredModeId ? { modeId: desiredModeId } : {}),
          ...(desiredThinking ? { thinkingOptionId: desiredThinking } : {}),
        },
        labels: {
          "lark-inbox/assistant": "true",
        },
      });
      knownAssistantIds.add(created.id);
      // Archive previous shared Lark assistant agents only after the new one is created cleanly
      for (const old of sharedAssistantAgents) {
        if (old.id !== created.id) {
          await paseo.agents.ref(old.id).archive().catch(() => {});
        }
      }
      settings = { ...settings, targetAgentId: created.id, defaultProvider: resolvedProvider };
      scheduleBroadcast();
      return { ok: true, agentId: created.id, provider: resolvedProvider, error: null };
    } catch (err) {
      return {
        ok: false,
        agentId: null,
        provider: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  server.handle(untrackInquiryRpc, async (input) => executeUntrackInquiry(input));

  server.handle(promoteSessionRpc, async (input, { paseo }) => {
    chatRouter.attachPaseo(paseo);
    const paths = resolvePaths(settings);
    const recentDrafts = store
      .list()
      .filter((d) => d.chatId === input.chatId)
      .slice(0, 3);
    const fallbackLines: string[] = [];
    for (const d of recentDrafts.reverse()) {
      for (const m of d.messages.slice(-5)) {
        const who = m.senderName || m.senderId || "对方";
        fallbackLines.push(`${who}: ${m.content}`);
      }
      if (d.reasoning) fallbackLines.push(`AI 摘要: ${d.reasoning}`);
      if (d.draftText) fallbackLines.push(`草稿/已发: ${d.draftText}`);
    }
    const res = await chatRouter.promoteChatToForeground({
      chatId: input.chatId,
      chatName: input.chatName || recentDrafts[0]?.chatName || input.chatId,
      sourceAgentId: input.sourceAgentId,
      title: input.title,
      bindChat: input.bindChat,
      cwd: input.cwd,
      workspaceId: input.workspaceId,
      fallbackContext: fallbackLines.join("\n"),
      settings,
      paths,
    });
    if (res.ok && res.agentId) {
      sessionAffinity.recordInteraction({
        chatId: input.chatId,
        chatName: input.chatName || recentDrafts[0]?.chatName || input.chatId,
        agentId: res.agentId,
        source: "promoted",
        topic: res.title || input.chatName || "",
      });
      if (input.bindChat) {
        knownAssistantIds.add(res.agentId);
        scheduleBroadcast();
      }
    }
    return res;
  });

  server.handle(checkAuthRpc, async () => {
    const paths = resolvePaths(settings);
    const res = await checkLarkAuthOnline(paths, settings.region);
    const status = buildStatus();
    if (res.authenticated && settings.enabled && settings.autoManageListener) {
      listener.start(paths, settings.region, true);
    }
    return {
      ok: res.ok,
      authenticated: res.authenticated,
      output: res.output,
      status: buildStatus(),
    };
  });

  let cachedTokenStats: ReturnType<typeof computeLarkTokenStats> | null = null;
  const TOKEN_STATS_CACHE_TTL_MS = 30_000;

  server.handle(getTokenStatsRpc, async ({ forceRefresh }) => {
    const now = Date.now();
    if (!forceRefresh && cachedTokenStats && now - cachedTokenStats.generatedAt < TOKEN_STATS_CACHE_TTL_MS) {
      return cachedTokenStats;
    }
    const paths = resolvePaths(settings);
    const report = computeLarkTokenStats({
      chatAgentsPath: paths.chatAgentsPath,
      routerUsagePath: paths.routerUsagePath,
      drafts: store.list(),
    });
    cachedTokenStats = report;
    return report;
  });

  const larkToolByName = new Map(larkTools.map((tool) => [tool.name, tool]));
  const executeExternalLarkTool = async (
    toolName: string,
    rawInput: Record<string, unknown>,
    cwd?: string,
  ): Promise<{ ok: boolean; text?: string; structuredContent?: unknown; error?: string }> => {
    const tool = larkToolByName.get(toolName);
    if (!tool) {
      return { ok: false, error: `tool not found: ${toolName}` };
    }
    const parsed = tool.input.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        error: parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "),
      };
    }
    const execCtx = {
      agent: {
        id: "external-mcp",
        cwd: typeof cwd === "string" && cwd.trim() ? cwd.trim() : undefined,
      },
    } as unknown as Parameters<typeof tool.execute>[1];
    const out = await tool.execute(parsed.data as never, execCtx);
    return {
      ok: true,
      text: out?.text ?? "",
      structuredContent: out?.structuredContent,
    };
  };

  // Local Unix-socket IPC bridge so sibling Paseo plugins (e.g. command-board) and external
  // local clients (e.g. Terminal Claude Code via mcp-server.mjs) can execute actions against
  // the live in-memory DraftStore, InquiryStore, settings, and Lark toolset.
  const ipcSocketPath = path.join(resolvePaths(settings).larkxHome, "paseo_lark_inbox.sock");
  let ipcServer: http.Server | null = null;
  try {
    mkdirSync(path.dirname(ipcSocketPath), { recursive: true });
    if (existsSync(ipcSocketPath)) {
      unlinkSync(ipcSocketPath);
    }
    ipcServer = http.createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/action") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "not found" }));
        return;
      }
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
        if (body.length > 256 * 1024) {
          req.destroy();
        }
      });
      req.on("end", () => {
        void (async () => {
          try {
            const payload = JSON.parse(body || "{}") as Record<string, unknown>;
            const action = typeof payload.action === "string" ? payload.action : "";
            const callerCwd = typeof payload.cwd === "string" ? payload.cwd : undefined;
            let result: unknown;
            if (action === "approve") {
              result = await executeApproveDraft({
                id: String(payload.id ?? ""),
                draftText: String(payload.draftText ?? ""),
                replyMode:
                  payload.replyMode === "direct" ||
                  payload.replyMode === "quote" ||
                  payload.replyMode === "thread"
                    ? payload.replyMode
                    : undefined,
                mentionSender:
                  typeof payload.mentionSender === "boolean" ? payload.mentionSender : undefined,
              });
            } else if (action === "react") {
              result = await executeReactDraft({
                id: String(payload.id ?? ""),
                reactionType: (String(payload.reactionType ?? "OK") || "OK") as LarkReactionType,
                msgId: typeof payload.msgId === "string" ? payload.msgId : undefined,
              });
            } else if (action === "ignore") {
              result = await executeIgnoreDraft({
                id: String(payload.id ?? ""),
                reason: typeof payload.reason === "string" ? payload.reason : undefined,
              });
            } else if (action === "revise") {
              result = await executeReviseDraft({
                id: String(payload.id ?? ""),
                instruction: String(payload.instruction ?? ""),
              });
            } else if (action === "delete") {
              result = executeDeleteDraft({ id: String(payload.id ?? "") });
            } else if (action === "untrack") {
              result = executeUntrackInquiry({
                chatId: String(payload.chatId ?? ""),
                inquiryId: typeof payload.inquiryId === "string" ? payload.inquiryId : undefined,
              });
            } else if (action === "bound_chats") {
              const paths = resolvePaths(settings);
              const acct = readLocalAccountInfo(paths, settings.region);
              const boundChats = resolveChatsBoundToAgent(
                settings,
                { cwd: callerCwd },
                (cid) =>
                  resolveChatMetaFromDb(paths.dbPath, cid, acct.userId) ??
                  resolveCachedChatMeta(paths.entityLabelsPath, cid),
              );
              const text =
                boundChats.length === 0
                  ? `当前目录（${callerCwd || "未提供"}）未绑定任何飞书会话，可调用 lark_search_chats 搜索目标群聊或联系人。`
                  : `当前目录已绑定的飞书会话 (${boundChats.length}):\n${boundChats
                      .map((c) => `- 「${c.chatName}」（${c.chatType}，chat_id=${c.chatId}）`)
                      .join("\n")}`;
              result = {
                ok: true,
                text,
                structuredContent: { cwd: callerCwd ?? "", boundChats },
              };
            } else if (action === "search_chats") {
              result = await executeExternalLarkTool(
                "lark_search_chats",
                {
                  ...(payload.query !== undefined ? { query: payload.query } : {}),
                  ...(payload.online !== undefined ? { online: payload.online } : {}),
                  ...(payload.includeNonWhitelisted !== undefined
                    ? { includeNonWhitelisted: payload.includeNonWhitelisted }
                    : {}),
                },
                callerCwd,
              );
            } else if (action === "read_messages") {
              result = await executeExternalLarkTool(
                "lark_read_messages",
                {
                  chatId: payload.chatId,
                  ...(payload.limit !== undefined ? { limit: payload.limit } : {}),
                  ...(payload.anchor !== undefined ? { anchor: payload.anchor } : {}),
                  ...(payload.afterMsgId !== undefined ? { afterMsgId: payload.afterMsgId } : {}),
                },
                callerCwd,
              );
            } else if (action === "download_image") {
              result = await executeExternalLarkTool(
                "lark_download_message_image",
                {
                  msgId: payload.msgId,
                  ...(payload.chatId !== undefined ? { chatId: payload.chatId } : {}),
                },
                callerCwd,
              );
            } else if (action === "ask_chat") {
              // External MCP callers send without reply-tracking / callback monitoring
              result = await executeExternalLarkTool(
                "lark_ask_chat",
                {
                  chatId: payload.chatId,
                  ...(payload.text !== undefined ? { text: payload.text } : {}),
                  ...(payload.markdown !== undefined ? { markdown: payload.markdown } : {}),
                  ...(payload.images !== undefined ? { images: payload.images } : {}),
                  ...(payload.files !== undefined ? { files: payload.files } : {}),
                  ...(payload.forwardMsgIds !== undefined
                    ? { forwardMsgIds: payload.forwardMsgIds }
                    : {}),
                  ...(payload.forwardMerge !== undefined
                    ? { forwardMerge: payload.forwardMerge }
                    : {}),
                  ...(payload.chatName !== undefined ? { chatName: payload.chatName } : {}),
                  ...(payload.chatType !== undefined ? { chatType: payload.chatType } : {}),
                  ...(payload.mentions !== undefined ? { mentions: payload.mentions } : {}),
                  ...(payload.anchor !== undefined ? { anchor: payload.anchor } : {}),
                  ...(payload.quoteMsgId !== undefined ? { quoteMsgId: payload.quoteMsgId } : {}),
                  ...(payload.replyMode !== undefined ? { replyMode: payload.replyMode } : {}),
                  ...(payload.reason !== undefined ? { reason: payload.reason } : {}),
                  trackReply: false,
                },
                callerCwd,
              );
            } else {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: `unknown action: ${action}` }));
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(result));
          } catch (err) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          }
        })();
      });
    });
    ipcServer.listen(ipcSocketPath, () => {
      try {
        chmodSync(ipcSocketPath, 0o600);
      } catch {
        // non-fatal
      }
    });
    ipcServer.on("error", (err) => {
      console.warn(`[lark-inbox] local IPC socket error: ${err.message}`);
    });
  } catch (err) {
    console.warn(
      `[lark-inbox] failed to start local IPC socket: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return async () => {
    clearInterval(pollTimer);
    removeArchiveAfterHook();
    removePermissionHook();
    removeOpenHook();
    removeTurnBeforeHook();
    removeTurnAfterHook();
    unsubscribeSettings();
    unsubscribeStore();
    unsubscribeInquiries();
    if (ipcServer) {
      await new Promise<void>((resolve) => ipcServer!.close(() => resolve()));
      try {
        if (existsSync(ipcSocketPath)) unlinkSync(ipcSocketPath);
      } catch {
        // ignore
      }
    }
    await listener.stop();
  };
}
