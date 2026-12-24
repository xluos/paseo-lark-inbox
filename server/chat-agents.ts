import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { LarkInboxSettings, PermissionMode } from "../shared/contracts";
import { createAgentAndSendViaCli, dispatchPromptToAgent } from "./lark-cli";
import { expandHome, type ResolvedPaths } from "./paths";
import {
  canCoalesceQueuedPrompt,
  coalesceFeishuPrompts,
  parseFeishuPromptEnvelope,
} from "./queue-coalesce";
import {
  appendArchivedSessionIndexToPrompt,
  buildArchivedSessionSummary,
  extractCleanTurnsFromTimeline,
  isSessionIdleExpired,
  MAX_ARCHIVED_SESSIONS_PER_CHAT,
  pruneArchivedSessions,
  removeEvictedTranscriptFiles,
  sanitizeUserTurnText,
  writeCleanTranscriptFile,
  type ArchivedChatSession,
  type ArchiveReason,
  type CleanTranscriptTurn,
  type TimelineEntryLike,
} from "./session-history";

type PaseoApi = PluginHandlerContext["paseo"];

const MAX_TIMELINE_PAGES = 5;
const TIMELINE_PAGE_LIMIT = 200;

export interface ChatAgentRecord {
  chatId: string;
  agentId: string;
  chatName: string;
  title?: string;
  provider: string;
  cwd: string;
  workspaceId?: string;
  background: boolean;
  modeId?: string;
  thinkingOptionId?: string;
  createdAt?: number;
  updatedAt: number;
  lastUserPreview?: string;
}

export interface ChatAgentRouterOptions {
  now?: () => number;
  maxArchivedPerChat?: number;
}

export async function resolveFullProvider(
  paseo: PaseoApi | null,
  rawProvider: string,
): Promise<string> {
  const trimmed = rawProvider.trim() || "codex";
  if (trimmed.includes("/")) return trimmed;
  if (!paseo) return trimmed;
  try {
    const modelRes = await paseo.providers.listModels(trimmed);
    const models = modelRes.models ?? [];
    const preferred =
      models.find((m) => m.isDefault) ??
      models.find((m) => m.id.includes("gemini-4-neon")) ??
      models[0];
    if (preferred) {
      return `${trimmed}/${preferred.id}`;
    }
  } catch {
    // fallback to rawProvider
  }
  return trimmed;
}

export async function resolveModeIdForProvider(
  paseo: PaseoApi | null,
  fullProviderModel: string,
  preference: PermissionMode,
): Promise<string | undefined> {
  if (preference === "default") return undefined;
  const providerId = fullProviderModel.split("/")[0]?.trim() || fullProviderModel.trim();
  if (!providerId) return undefined;

  if (paseo) {
    try {
      const res = await paseo.providers.listModes(providerId);
      const modes = res.modes ?? [];
      if (modes.length > 0) {
        if (preference === "full-access") {
          const match =
            modes.find((m) => m.id === "full-access") ??
            modes.find((m) => m.id === "bypassPermissions") ??
            modes.find((m) => m.id === "full") ??
            modes.find((m) => /full\s*access/i.test(m.label)) ??
            modes.find((m) => m.id === "auto");
          return match?.id;
        }
        if (preference === "auto") {
          const match =
            modes.find((m) => m.id === "auto-review") ??
            modes.find((m) => m.id === "auto");
          return match?.id;
        }
      }
    } catch {
      // fall through to heuristic
    }
  }

  if (preference === "full-access") {
    if (providerId.includes("codex")) return "full-access";
    if (providerId === "claude") return "bypassPermissions";
    if (providerId === "omp") return "full";
    if (providerId.includes("antigravity")) return "auto";
  }
  if (preference === "auto" && providerId.includes("codex")) {
    return "auto-review";
  }
  return undefined;
}

export async function resolveThinkingForModel(
  paseo: PaseoApi | null,
  fullProviderModel: string,
  desiredThinking: string,
): Promise<string | undefined> {
  const target = desiredThinking.trim();
  if (!target) return undefined;
  const slashIdx = fullProviderModel.indexOf("/");
  const providerId = slashIdx > 0 ? fullProviderModel.slice(0, slashIdx) : fullProviderModel;
  const modelId = slashIdx > 0 ? fullProviderModel.slice(slashIdx + 1) : "";

  if (paseo && providerId) {
    try {
      const modelRes = await paseo.providers.listModels(providerId);
      const entry = (modelRes.models ?? []).find((m) => m.id === modelId);
      const options = entry?.thinkingOptions ?? [];
      if (options.length > 0) {
        const exact = options.find((o) => o.id === target);
        if (exact) return exact.id;
        const fuzzy = options.find((o) => o.id.toLowerCase() === target.toLowerCase());
        if (fuzzy) return fuzzy.id;
        if (target === "high") {
          const highLike =
            options.find((o) => /high/i.test(o.id) || /high/i.test(o.label)) ??
            options[options.length - 1];
          return highLike?.id;
        }
        return undefined;
      }
    } catch {
      // fall through to target directly
    }
  }
  return target;
}

export function resolveValidCwd(rawCwd: string): { ok: true; cwd: string } | { ok: false; error: string } {
  const cwd = expandHome(rawCwd) || homedir();
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
    return { ok: false, error: `工作目录不存在或不是文件夹: ${cwd}` };
  }
  return { ok: true, cwd };
}

export function buildPromoteHandoffPrompt(options: {
  chatId: string;
  chatName: string;
  bindChat: boolean;
  turns: CleanTranscriptTurn[];
  transcriptPath?: string;
  fallbackContext?: string;
}): string {
  const { chatId, chatName, bindChat, turns, transcriptPath, fallbackContext } = options;
  const label = chatName || chatId;
  const lines: string[] = [
    bindChat
      ? `主人已将飞书会话「${label}」(chat_id=${chatId}) 的后台会话转为前台持续跟进，并已将该飞书会话绑定到当前会话（后续新消息会直接路由到这里）。`
      : `主人已从飞书会话「${label}」(chat_id=${chatId}) 发起了一个前台独立跟进任务（未绑定原飞书会话，原飞书会话仍按默认方式处理）。`,
    "",
  ];

  const recentTurns = turns.slice(-12);
  if (recentTurns.length > 0) {
    lines.push("以下是原后台会话的近期上下文记录：");
    lines.push("");
    for (const t of recentTurns) {
      const roleLabel = t.role === "user" ? "输入/飞书来信" : "助手分析/回复";
      const snippet = t.text.length > 1200 ? `${t.text.slice(0, 1200)}…（已截断）` : t.text;
      lines.push(`[${roleLabel}]`);
      lines.push(snippet);
      lines.push("");
    }
    if (transcriptPath) {
      lines.push(`完整原始对话记录已保存至：${transcriptPath}（如需追溯更早细节可直接读取）。`);
      lines.push("");
    }
  } else if (fallbackContext?.trim()) {
    lines.push("以下是该飞书会话的近期收件箱记录：");
    lines.push("");
    lines.push(fallbackContext.trim());
    lines.push("");
  }

  lines.push(
    bindChat
      ? "请先吸收上述背景，用 2～3 句话简短概括当前进展与待处理事项并确认已接手。现在不要主动给飞书发消息，等待主人下一步指令。后续若收到外部 `<feishu_messages>` 来信，仍需通过 `lark_upsert_draft` 提交草稿；若主人在当前前台会话里直接指示你发飞书消息或回复对方，可直接调用 `lark_ask_chat` 免确认发送。"
      : "请先吸收上述背景，用 2～3 句话简短概括当前进展与待处理事项并确认已接手。现在不要主动给飞书发消息，等待主人下一步指令。",
  );
  return lines.join("\n");
}

export class ChatAgentRouter {
  private mapPath: string;
  private records = new Map<string, ChatAgentRecord>();
  private agentToChat = new Map<string, string>();
  private archivedSessions = new Map<string, ArchivedChatSession[]>();
  private livePaseo: PaseoApi | null = null;
  private now: () => number;
  private maxArchivedPerChat: number;
  private deliveryLocks = new Map<string, Promise<void>>();

  constructor(mapPath: string, options: ChatAgentRouterOptions = {}) {
    this.mapPath = mapPath;
    this.now = options.now ?? (() => Date.now());
    this.maxArchivedPerChat = options.maxArchivedPerChat ?? MAX_ARCHIVED_SESSIONS_PER_CHAT;
    this.load();
  }

  attachPaseo(paseo: PaseoApi): void {
    this.livePaseo = paseo;
  }

  getPaseo(): PaseoApi | null {
    return this.livePaseo;
  }

  setMapPath(nextPath: string): void {
    if (nextPath === this.mapPath) return;
    this.mapPath = nextPath;
    this.load();
  }

  private load(): void {
    this.records.clear();
    this.agentToChat.clear();
    this.archivedSessions.clear();
    if (!existsSync(this.mapPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.mapPath, "utf8")) as {
        chats?: Record<string, ChatAgentRecord>;
        archivedSessions?: Record<string, ArchivedChatSession[]>;
      };
      const chats = parsed.chats ?? {};
      for (const [chatId, rec] of Object.entries(chats)) {
        if (rec && typeof rec.agentId === "string" && rec.agentId) {
          this.records.set(chatId, rec);
          this.agentToChat.set(rec.agentId, chatId);
        }
      }
      const archived = parsed.archivedSessions ?? {};
      for (const [chatId, list] of Object.entries(archived)) {
        if (!Array.isArray(list)) continue;
        const valid = list
          .filter(
            (item): item is ArchivedChatSession =>
              Boolean(item) &&
              typeof item.agentId === "string" &&
              item.agentId.length > 0 &&
              typeof item.transcriptPath === "string",
          )
          .sort((a, b) => b.endedAt - a.endedAt)
          .slice(0, this.maxArchivedPerChat);
        if (valid.length > 0) {
          this.archivedSessions.set(chatId, valid);
        }
      }
    } catch {
      // ignore corrupt mapping file
    }
  }

  private save(): void {
    try {
      mkdirSync(path.dirname(this.mapPath), { recursive: true });
      const chats: Record<string, ChatAgentRecord> = {};
      for (const [chatId, rec] of this.records.entries()) {
        chats[chatId] = rec;
      }
      const archivedSessions: Record<string, ArchivedChatSession[]> = {};
      for (const [chatId, list] of this.archivedSessions.entries()) {
        if (list.length > 0) {
          archivedSessions[chatId] = list;
        }
      }
      const tmp = `${this.mapPath}.tmp`;
      writeFileSync(tmp, JSON.stringify({ chats, archivedSessions }, null, 2), "utf8");
      renameSync(tmp, this.mapPath);
    } catch (err) {
      console.error("[lark-inbox] failed to save chat agent map:", err);
    }
  }

  activeSessionCount(): number {
    return this.records.size;
  }

  isKnownAgent(agentId: string): boolean {
    return this.agentToChat.has(agentId);
  }

  getAgentIdForChat(chatId: string): string | null {
    return this.records.get(chatId)?.agentId ?? null;
  }

  listArchivedSessions(chatId: string): ArchivedChatSession[] {
    return [...(this.archivedSessions.get(chatId) ?? [])];
  }

  getArchivedSession(chatId: string, agentId: string): ArchivedChatSession | null {
    return (this.archivedSessions.get(chatId) ?? []).find((s) => s.agentId === agentId) ?? null;
  }

  private setRecord(rec: ChatAgentRecord): void {
    const prev = this.records.get(rec.chatId);
    if (prev && prev.agentId !== rec.agentId) {
      this.agentToChat.delete(prev.agentId);
    }
    this.records.set(rec.chatId, rec);
    this.agentToChat.set(rec.agentId, rec.chatId);
    this.save();
  }

  private removeRecord(chatId: string): void {
    const prev = this.records.get(chatId);
    if (prev) {
      this.agentToChat.delete(prev.agentId);
      this.records.delete(chatId);
      this.save();
    }
  }

  private recordArchivedSession(entry: ArchivedChatSession, chatSessionsDir: string): void {
    const prevList = this.archivedSessions.get(entry.chatId) ?? [];
    const { kept, evicted } = pruneArchivedSessions(prevList, entry, this.maxArchivedPerChat);
    this.archivedSessions.set(entry.chatId, kept);
    removeEvictedTranscriptFiles(chatSessionsDir, evicted);
    this.save();
  }

  private async captureCleanTurns(
    agentId: string,
    fallbackPreview?: string,
    fallbackTimestampMs?: number,
  ): Promise<CleanTranscriptTurn[]> {
    if (this.livePaseo) {
      try {
        const ref = this.livePaseo.agents.ref(agentId);
        if (ref?.timeline && typeof ref.timeline.refetch === "function") {
          const pages: TimelineEntryLike[][] = [];
          let page = await ref.timeline.refetch({
            direction: "tail",
            limit: TIMELINE_PAGE_LIMIT,
            projection: "projected",
          });
          if (Array.isArray(page?.entries) && page.entries.length > 0) {
            pages.push(page.entries);
          }
          let pageCount = 1;
          while (page?.hasOlder && page.startCursor && pageCount < MAX_TIMELINE_PAGES) {
            page = await ref.timeline.refetch({
              direction: "before",
              cursor: page.startCursor,
              limit: TIMELINE_PAGE_LIMIT,
              projection: "projected",
            });
            if (!Array.isArray(page?.entries) || page.entries.length === 0) break;
            pages.push(page.entries);
            pageCount += 1;
          }
          const orderedEntries = pages.reverse().flat();
          const turns = extractCleanTurnsFromTimeline(orderedEntries);
          if (turns.length > 0) {
            return turns;
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[lark-inbox] failed to fetch timeline for archived agent ${agentId}:`, msg);
      }
    }

    const cleanedFallback = fallbackPreview ? sanitizeUserTurnText(fallbackPreview) : "";
    if (cleanedFallback) {
      return [
        {
          role: "user",
          timestamp: fallbackTimestampMs ? new Date(fallbackTimestampMs).toISOString() : "",
          text: cleanedFallback,
        },
      ];
    }
    return [];
  }

  private async prepareArchivedSession(
    existing: ChatAgentRecord,
    reason: ArchiveReason,
    chatSessionsDir: string,
  ): Promise<ArchivedChatSession> {
    const endedAt = existing.updatedAt || this.now();
    const startedAt = existing.createdAt ?? endedAt;
    const title = existing.title || `飞书 · ${existing.chatName || existing.chatId}`.slice(0, 60);
    const turns = await this.captureCleanTurns(
      existing.agentId,
      existing.lastUserPreview,
      endedAt,
    );
    const summary = buildArchivedSessionSummary(turns, title);
    const transcriptPath = writeCleanTranscriptFile(
      chatSessionsDir,
      {
        chatId: existing.chatId,
        chatName: existing.chatName,
        agentId: existing.agentId,
        title,
        startedAt,
        endedAt,
        reason,
      },
      turns,
    );

    return {
      chatId: existing.chatId,
      chatName: existing.chatName,
      agentId: existing.agentId,
      title,
      summary,
      startedAt,
      endedAt,
      turnCount: turns.length,
      transcriptPath,
      reason,
    };
  }

  async sendToChat(options: {
    chatId: string;
    chatName: string;
    prompt: string;
    settings: LarkInboxSettings;
    paths: ResolvedPaths;
    overrideCwd?: string;
    isBoundAgentStale?: (agentId: string) => boolean;
    onStaleBoundAgent?: (chatId: string, agentId: string, reason: string) => void;
  }): Promise<{
    ok: boolean;
    agentId: string | null;
    output: string;
    queuedBehindRunningTurn?: boolean;
    coalescedCount?: number;
  }> {
    const {
      chatId,
      chatName,
      prompt,
      settings,
      paths,
      overrideCwd,
      isBoundAgentStale,
      onStaleBoundAgent,
    } = options;

    const chatBinding = settings.chatWorkspaces?.[chatId];
    const boundAgentId = chatBinding?.agentId?.trim() || "";

    // Explicit per-chat bound Paseo session/agent takes highest priority (foreground session -> queue + coalesce)
    if (boundAgentId && !isBoundAgentStale?.(boundAgentId)) {
      const sent = await this.deliverPrompt(paths, boundAgentId, prompt, {
        activeTurnBehavior: "queue",
      });
      if (sent.ok) {
        return {
          ok: true,
          agentId: boundAgentId,
          output: sent.output,
          queuedBehindRunningTurn: sent.queuedBehindRunningTurn,
          coalescedCount: sent.coalescedCount,
        };
      }
      if (!/not found|archived|unknown agent/i.test(sent.output)) {
        return { ok: false, agentId: boundAgentId, output: sent.output };
      }
      onStaleBoundAgent?.(chatId, boundAgentId, sent.output);
      console.warn(
        `[lark-inbox] bound session ${boundAgentId} for "${chatName || chatId}" is unavailable (${sent.output}), falling back to workspace/default routing`,
      );
    }

    const trimmedOverrideCwd = overrideCwd?.trim() || "";
    const desiredWorkspaceId = trimmedOverrideCwd ? "" : chatBinding?.workspaceId?.trim() || "";
    const hasWorkspaceBinding = Boolean(
      trimmedOverrideCwd || desiredWorkspaceId || chatBinding?.cwd?.trim(),
    );

    // Shared single-assistant mode (dedicated assistant -> steer + queue coalesce fallback)
    if (settings.sessionMode === "shared" && !hasWorkspaceBinding) {
      if (!settings.targetAgentId) {
        return {
          ok: false,
          agentId: null,
          output: "尚未绑定目标飞书助手 Agent，请在设置页选择模型或创建助手",
        };
      }
      const res = await this.deliverPrompt(paths, settings.targetAgentId, prompt, {
        activeTurnBehavior: "steer",
      });
      return {
        ok: res.ok,
        agentId: settings.targetAgentId,
        output: res.output,
        queuedBehindRunningTurn: res.queuedBehindRunningTurn,
        coalescedCount: res.coalescedCount,
      };
    }

    // Per-chat independent session mode (supports per-chat workspace/cwd override!)
    const rawDesiredCwd =
      trimmedOverrideCwd || chatBinding?.cwd?.trim() || settings.defaultWorkspaceCwd;
    const cwdCheck = resolveValidCwd(rawDesiredCwd);
    if (!cwdCheck.ok) {
      return { ok: false, agentId: null, output: cwdCheck.error };
    }
    const desiredCwd = cwdCheck.cwd;
    const desiredBackground = settings.sessionMode === "per_chat_background";
    const resolvedProvider = await resolveFullProvider(this.livePaseo, settings.defaultProvider);
    const desiredModeId = await resolveModeIdForProvider(
      this.livePaseo,
      resolvedProvider,
      settings.defaultPermissionMode,
    );
    const desiredThinking = await resolveThinkingForModel(
      this.livePaseo,
      resolvedProvider,
      settings.defaultThinkingOptionId,
    );

    const nowMs = this.now();
    const existing = this.records.get(chatId);
    const configMatches =
      existing &&
      existing.provider === resolvedProvider &&
      existing.cwd === desiredCwd &&
      (existing.workspaceId ?? "") === desiredWorkspaceId &&
      existing.background === desiredBackground &&
      (existing.modeId ?? "") === (desiredModeId ?? "") &&
      (existing.thinkingOptionId ?? "") === (desiredThinking ?? "");

    const idleExpired = Boolean(
      existing && isSessionIdleExpired(existing.updatedAt, settings.sessionIdleResetMinutes, nowMs),
    );
    const cleanedPreview = sanitizeUserTurnText(prompt).slice(0, 400);

    let archiveReason: ArchiveReason | null = null;

    if (configMatches && existing && !idleExpired) {
      // Dedicated per-chat Feishu assistant -> steer mid-turn when supported, with queue coalescing fallback
      const sent = await this.deliverPrompt(paths, existing.agentId, prompt, {
        activeTurnBehavior: "steer",
      });
      if (sent.ok) {
        existing.updatedAt = nowMs;
        if (!existing.createdAt) existing.createdAt = nowMs;
        if (cleanedPreview) existing.lastUserPreview = cleanedPreview;
        if (chatName && existing.chatName !== chatName) existing.chatName = chatName;
        this.save();
        return {
          ok: true,
          agentId: existing.agentId,
          output: sent.output,
          queuedBehindRunningTurn: sent.queuedBehindRunningTurn,
          coalescedCount: sent.coalescedCount,
        };
      }
      // Agent might have been deleted/archived externally; recreate cleanly below
      console.warn(
        `[lark-inbox] existing per-chat agent ${existing.agentId} failed (${sent.output}), recreating for ${chatName}`,
      );
      archiveReason = "recreated";
      this.removeRecord(chatId);
    } else if (existing) {
      archiveReason = idleExpired ? "idle_timeout" : "config_changed";
      if (idleExpired) {
        const idleMinutes = Math.round((nowMs - existing.updatedAt) / 60_000);
        console.log(
          `[lark-inbox] chat "${chatName || chatId}" idle ${idleMinutes}m > ${settings.sessionIdleResetMinutes}m; rotating session ${existing.agentId}`,
        );
      }
    }

    let pendingArchive: ArchivedChatSession | null = null;
    if (existing && archiveReason) {
      try {
        pendingArchive = await this.prepareArchivedSession(
          existing,
          archiveReason,
          paths.chatSessionsDir,
        );
      } catch (err) {
        console.warn("[lark-inbox] failed to archive clean transcript before rotation:", err);
      }
    }

    const recentArchivedForPrompt = pendingArchive
      ? pruneArchivedSessions(
          this.listArchivedSessions(chatId),
          pendingArchive,
          this.maxArchivedPerChat,
        ).kept
      : this.listArchivedSessions(chatId);

    const initialPrompt = appendArchivedSessionIndexToPrompt(
      prompt,
      chatId,
      recentArchivedForPrompt,
    );
    const title = `飞书 · ${chatName || chatId}`.slice(0, 60);

    // Preferred path: use live subprocess PaseoApi (supports background: true and workspace binding!)
    if (this.livePaseo) {
      try {
        const agentConfig = {
          provider: resolvedProvider,
          ...(desiredModeId ? { modeId: desiredModeId } : {}),
          ...(desiredThinking ? { thinkingOptionId: desiredThinking } : {}),
        };
        const agentLabels = {
          "lark-inbox/assistant": "true",
          "lark-inbox/chat-id": chatId,
        };
        let created;
        let boundWorkspaceId = desiredWorkspaceId;
        if (desiredWorkspaceId && this.livePaseo.workspaces?.ref) {
          try {
            created = await this.livePaseo.workspaces.ref(desiredWorkspaceId).agents.create({
              title,
              config: agentConfig,
              background: desiredBackground,
              labels: agentLabels,
              prompt: initialPrompt,
            });
          } catch (wsErr) {
            const wsMsg = wsErr instanceof Error ? wsErr.message : String(wsErr);
            console.warn(
              `[lark-inbox] workspace ${desiredWorkspaceId} create failed (${wsMsg}), falling back to cwd ${desiredCwd}`,
            );
            boundWorkspaceId = "";
            created = await this.livePaseo.agents.create({
              cwd: desiredCwd,
              title,
              config: agentConfig,
              background: desiredBackground,
              labels: agentLabels,
              prompt: initialPrompt,
            });
          }
        } else {
          created = await this.livePaseo.agents.create({
            cwd: desiredCwd,
            title,
            config: agentConfig,
            background: desiredBackground,
            labels: agentLabels,
            prompt: initialPrompt,
          });
        }

        // Persist archive metadata and archive superseded agent only after creation succeeded
        if (pendingArchive && pendingArchive.agentId !== created.id) {
          this.recordArchivedSession(pendingArchive, paths.chatSessionsDir);
        }
        if (existing && existing.agentId !== created.id) {
          await this.livePaseo.agents.ref(existing.agentId).archive().catch(() => {});
        }

        const createdAtMs = this.now();
        this.setRecord({
          chatId,
          agentId: created.id,
          chatName: chatName || chatId,
          title,
          provider: resolvedProvider,
          cwd: desiredCwd,
          ...(boundWorkspaceId ? { workspaceId: boundWorkspaceId } : {}),
          background: desiredBackground,
          modeId: desiredModeId,
          thinkingOptionId: desiredThinking,
          createdAt: createdAtMs,
          updatedAt: createdAtMs,
          lastUserPreview: cleanedPreview || undefined,
        });
        console.log(
          `[lark-inbox] created ${desiredBackground ? "background" : "visible"} session ${created.id} for "${chatName}" (${resolvedProvider}, cwd=${desiredCwd}${boundWorkspaceId ? `, ws=${boundWorkspaceId}` : ""}, mode=${desiredModeId ?? "default"}, thinking=${desiredThinking ?? "default"})`,
        );
        return { ok: true, agentId: created.id, output: "created" };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn("[lark-inbox] livePaseo create failed, falling back to CLI:", msg);
      }
    }

    // Fallback when no client has attached livePaseo yet
    const cliRes = await createAgentAndSendViaCli(paths, {
      title,
      provider: resolvedProvider,
      cwd: desiredCwd,
      chatId,
      prompt: initialPrompt,
      modeId: desiredModeId,
      thinkingOptionId: desiredThinking,
    });
    if (cliRes.ok && cliRes.agentId) {
      if (pendingArchive && pendingArchive.agentId !== cliRes.agentId) {
        this.recordArchivedSession(pendingArchive, paths.chatSessionsDir);
      }
      const createdAtMs = this.now();
      this.setRecord({
        chatId,
        agentId: cliRes.agentId,
        chatName: chatName || chatId,
        title,
        provider: resolvedProvider,
        cwd: desiredCwd,
        background: false,
        modeId: desiredModeId,
        thinkingOptionId: desiredThinking,
        createdAt: createdAtMs,
        updatedAt: createdAtMs,
        lastUserPreview: cleanedPreview || undefined,
      });
    }
    return cliRes;
  }

  async promoteChatToForeground(options: {
    chatId: string;
    chatName: string;
    sourceAgentId?: string;
    title?: string;
    bindChat: boolean;
    cwd?: string;
    workspaceId?: string;
    fallbackContext?: string;
    settings: LarkInboxSettings;
    paths: ResolvedPaths;
  }): Promise<{
    ok: boolean;
    agentId: string | null;
    title: string | null;
    cwd: string | null;
    workspaceId: string | null;
    bound: boolean;
    archivedSource: boolean;
    error: string | null;
  }> {
    const {
      chatId,
      chatName,
      sourceAgentId,
      bindChat,
      cwd: overrideCwd,
      workspaceId: overrideWorkspaceId,
      fallbackContext,
      settings,
      paths,
    } = options;

    if (!this.livePaseo) {
      return {
        ok: false,
        agentId: null,
        title: null,
        cwd: null,
        workspaceId: null,
        bound: false,
        archivedSource: false,
        error: "Paseo 运行时未连接，请刷新收件箱后重试",
      };
    }

    const chatBinding = settings.chatWorkspaces?.[chatId];
    const explicitWorkspaceId = overrideWorkspaceId?.trim() || "";
    const explicitCwd = overrideCwd?.trim() || "";
    const hasExplicitTarget = Boolean(explicitWorkspaceId || explicitCwd);
    const desiredWorkspaceId = hasExplicitTarget
      ? explicitWorkspaceId
      : chatBinding?.workspaceId?.trim() || "";
    const rawDesiredCwd = hasExplicitTarget
      ? explicitCwd || settings.defaultWorkspaceCwd
      : chatBinding?.cwd?.trim() || settings.defaultWorkspaceCwd;
    const cwdCheck = resolveValidCwd(rawDesiredCwd);
    if (!cwdCheck.ok) {
      return {
        ok: false,
        agentId: null,
        title: null,
        cwd: null,
        workspaceId: null,
        bound: false,
        archivedSource: false,
        error: cwdCheck.error,
      };
    }
    const desiredCwd = cwdCheck.cwd;
    const resolvedProvider = await resolveFullProvider(this.livePaseo, settings.defaultProvider);
    const desiredModeId = await resolveModeIdForProvider(
      this.livePaseo,
      resolvedProvider,
      settings.defaultPermissionMode,
    );
    const desiredThinking = await resolveThinkingForModel(
      this.livePaseo,
      resolvedProvider,
      settings.defaultThinkingOptionId,
    );

    const existing = this.records.get(chatId);
    const effectiveSourceAgentId = (sourceAgentId?.trim() || existing?.agentId || "").trim();
    const resolvedChatName = chatName?.trim() || existing?.chatName || chatId;
    const nowMs = this.now();

    let turns: CleanTranscriptTurn[] = [];
    let transcriptPath: string | undefined;
    let pendingArchive: ArchivedChatSession | null = null;

    if (effectiveSourceAgentId) {
      turns = await this.captureCleanTurns(
        effectiveSourceAgentId,
        existing?.lastUserPreview,
        existing?.updatedAt ?? nowMs,
      );
      if (turns.length > 0) {
        const sourceTitle =
          existing?.title || `飞书 · ${resolvedChatName}`.slice(0, 60);
        transcriptPath = writeCleanTranscriptFile(
          paths.chatSessionsDir,
          {
            chatId,
            chatName: resolvedChatName,
            agentId: effectiveSourceAgentId,
            title: sourceTitle,
            startedAt: existing?.createdAt ?? nowMs,
            endedAt: existing?.updatedAt ?? nowMs,
            reason: "promoted",
          },
          turns,
        );
        if (bindChat && existing && existing.agentId === effectiveSourceAgentId) {
          pendingArchive = {
            chatId,
            chatName: resolvedChatName,
            agentId: existing.agentId,
            title: sourceTitle,
            summary: buildArchivedSessionSummary(turns, sourceTitle),
            startedAt: existing.createdAt ?? nowMs,
            endedAt: existing.updatedAt ?? nowMs,
            turnCount: turns.length,
            transcriptPath,
            reason: "promoted",
          };
        }
      }
    }

    const customTitle = options.title?.trim();
    const finalTitle = (
      customTitle ||
      (bindChat ? `飞书 · ${resolvedChatName}` : `跟进 · ${resolvedChatName}`)
    ).slice(0, 60);

    const handoffPrompt = buildPromoteHandoffPrompt({
      chatId,
      chatName: resolvedChatName,
      bindChat,
      turns,
      transcriptPath,
      fallbackContext,
    });

    const agentConfig = {
      provider: resolvedProvider,
      ...(desiredModeId ? { modeId: desiredModeId } : {}),
      ...(desiredThinking ? { thinkingOptionId: desiredThinking } : {}),
    };
    const agentLabels: Record<string, string> = bindChat
      ? {
          "lark-inbox/assistant": "true",
          "lark-inbox/chat-id": chatId,
          "lark-inbox/promoted": "true",
        }
      : {
          "lark-inbox/promoted-from-chat": chatId,
        };

    const createInNewTitledWorkspace = async () => {
      if (typeof this.livePaseo?.workspaces?.create === "function") {
        let wsHandle: Awaited<ReturnType<PaseoApi["workspaces"]["create"]>> | null = null;
        try {
          wsHandle = await this.livePaseo.workspaces.create({
            source: { kind: "directory", path: desiredCwd },
            title: finalTitle,
            background: false,
          });
          return await wsHandle.agents.create({
            title: finalTitle,
            config: agentConfig,
            background: false,
            labels: agentLabels,
            prompt: handoffPrompt,
          });
        } catch (wsCreateErr) {
          if (wsHandle && typeof wsHandle.archive === "function") {
            await wsHandle.archive().catch(() => {});
          }
          const wsCreateMsg =
            wsCreateErr instanceof Error ? wsCreateErr.message : String(wsCreateErr);
          console.warn(
            `[lark-inbox] promote titled workspace create failed (${wsCreateMsg}), falling back to agents.create in ${desiredCwd}`,
          );
        }
      }

      const fallbackAgent = await this.livePaseo!.agents.create({
        cwd: desiredCwd,
        title: finalTitle,
        config: agentConfig,
        background: false,
        labels: agentLabels,
        prompt: handoffPrompt,
      });
      if (
        fallbackAgent.workspaceId &&
        typeof this.livePaseo?.workspaces?.ref === "function"
      ) {
        const wsRef = this.livePaseo.workspaces.ref(fallbackAgent.workspaceId);
        if (typeof wsRef?.setTitle === "function") {
          await wsRef.setTitle(finalTitle).catch(() => {});
        }
      }
      return fallbackAgent;
    };

    try {
      let created;
      let boundWorkspaceId = desiredWorkspaceId;
      if (desiredWorkspaceId && this.livePaseo.workspaces?.ref) {
        try {
          created = await this.livePaseo.workspaces.ref(desiredWorkspaceId).agents.create({
            title: finalTitle,
            config: agentConfig,
            background: false,
            labels: agentLabels,
            prompt: handoffPrompt,
          });
        } catch (wsErr) {
          const wsMsg = wsErr instanceof Error ? wsErr.message : String(wsErr);
          console.warn(
            `[lark-inbox] promote workspace ${desiredWorkspaceId} create failed (${wsMsg}), falling back to cwd ${desiredCwd}`,
          );
          boundWorkspaceId = "";
          created = await createInNewTitledWorkspace();
        }
      } else {
        created = await createInNewTitledWorkspace();
      }

      let archivedSource = false;
      if (bindChat) {
        if (pendingArchive && pendingArchive.agentId !== created.id) {
          this.recordArchivedSession(pendingArchive, paths.chatSessionsDir);
        }
        if (existing && existing.agentId !== created.id) {
          await this.livePaseo.agents.ref(existing.agentId).archive().catch(() => {});
          this.removeRecord(chatId);
          archivedSource = true;
        }
      }

      console.log(
        `[lark-inbox] promoted chat "${resolvedChatName}" to foreground agent ${created.id} (bindChat=${bindChat}, cwd=${desiredCwd}${boundWorkspaceId ? `, ws=${boundWorkspaceId}` : ""})`,
      );

      return {
        ok: true,
        agentId: created.id,
        title: finalTitle,
        cwd: desiredCwd,
        workspaceId: boundWorkspaceId || null,
        bound: bindChat,
        archivedSource,
        error: null,
      };
    } catch (err) {
      return {
        ok: false,
        agentId: null,
        title: null,
        cwd: null,
        workspaceId: null,
        bound: false,
        archivedSource: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async withAgentDeliveryLock<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.deliveryLocks.get(agentId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.catch(() => {}).then(() => gate);
    this.deliveryLocks.set(agentId, chained);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.deliveryLocks.get(agentId) === chained) {
        this.deliveryLocks.delete(agentId);
      }
    }
  }

  async isAgentRunning(agentId: string): Promise<boolean> {
    if (!this.livePaseo || !agentId.trim()) return false;
    try {
      const ref = this.livePaseo.agents.ref(agentId);
      if (typeof ref?.refresh === "function") {
        const refreshed = await ref.refresh().catch(() => null);
        const status =
          (refreshed as { agent?: { status?: string } } | null)?.agent?.status ??
          (typeof ref.current === "function" ? ref.current()?.status : ref.status);
        if (status) return status === "running";
      }
      const status = typeof ref?.current === "function" ? ref.current()?.status : ref?.status;
      return status === "running";
    } catch {
      return false;
    }
  }

  async sendToAgentById(
    agentId: string,
    prompt: string,
    paths: ResolvedPaths,
    options: { activeTurnBehavior?: "queue" | "steer" } = {},
  ): Promise<{
    ok: boolean;
    output: string;
    queuedBehindRunningTurn?: boolean;
    coalescedCount?: number;
  }> {
    return this.deliverPrompt(paths, agentId, prompt, {
      activeTurnBehavior: options.activeTurnBehavior ?? "queue",
    });
  }

  private async deliverPrompt(
    paths: ResolvedPaths,
    agentId: string,
    prompt: string,
    options: { activeTurnBehavior?: "queue" | "steer" } = {},
  ): Promise<{
    ok: boolean;
    output: string;
    queuedBehindRunningTurn?: boolean;
    coalescedCount?: number;
  }> {
    const behavior = options.activeTurnBehavior ?? "queue";
    if (this.livePaseo) {
      return this.withAgentDeliveryLock(agentId, async () => {
        try {
          const ref = this.livePaseo!.agents.ref(agentId);
          const wasRunning = await this.isAgentRunning(agentId);
          let finalPrompt = prompt;
          let coalescedCount = 0;

          const incomingEnvelope = parseFeishuPromptEnvelope(prompt);
          if (
            incomingEnvelope &&
            typeof ref?.queue?.list === "function" &&
            typeof ref?.queue?.withdraw === "function"
          ) {
            try {
              const queueState = await ref.queue.list();
              const matchingItems = (queueState?.items ?? [])
                .filter((item) => canCoalesceQueuedPrompt(item.text, incomingEnvelope))
                .sort((a, b) => a.seq - b.seq);
              if (matchingItems.length > 0) {
                const withdrawnTexts: string[] = [];
                for (const item of matchingItems) {
                  try {
                    const wd = await ref.queue.withdraw(item.id);
                    if (wd?.withdrawn) {
                      withdrawnTexts.push(item.text);
                    }
                  } catch {
                    // Best-effort withdraw; keep going
                  }
                }
                if (withdrawnTexts.length > 0) {
                  const merged = coalesceFeishuPrompts(withdrawnTexts, prompt);
                  finalPrompt = merged.mergedPrompt;
                  coalescedCount = merged.coalescedCount;
                  console.log(
                    `[lark-inbox] coalesced ${coalescedCount} queued prompt(s) -> ${merged.totalMessages} msg(s) for agent ${agentId} (chat=${incomingEnvelope.chatId})`,
                  );
                }
              }
            } catch (queueErr) {
              console.warn(
                `[lark-inbox] queue coalesce check failed for agent ${agentId}, sending standalone:`,
                queueErr instanceof Error ? queueErr.message : String(queueErr),
              );
            }
          }

          await ref.send(finalPrompt, {
            activeTurnBehavior: behavior,
          });
          return {
            ok: true,
            output: behavior === "steer" ? "steered" : "queued",
            queuedBehindRunningTurn: wasRunning && behavior === "queue",
            coalescedCount,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // If agent no longer exists, don't fallback to CLI; let caller recreate
          if (/not found|archived|unknown agent/i.test(msg)) {
            return { ok: false, output: msg };
          }
          return dispatchPromptToAgent(paths, agentId, prompt);
        }
      });
    }
    return dispatchPromptToAgent(paths, agentId, prompt);
  }
}
