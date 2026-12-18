import { addLarkReaction, removeLarkReaction } from "./lark-cli";
import type { ResolvedPaths } from "./paths";

export const SELF_COMMAND_PROCESSING_REACTION = "OnIt";
export const SELF_COMMAND_DONE_REACTION = "DONE";

export interface ReactionOps {
  addReaction: typeof addLarkReaction;
  removeReaction: typeof removeLarkReaction;
}

interface TrackedSelfCommand {
  msgId: string;
  groupKey: string;
  agentId: string;
  processingReaction: string;
  doneReaction: string;
  startedAt: number;
}

const PLUGIN_ADDED_REACTION_TTL_MS = 120_000;

/**
 * Deterministic reaction lifecycle manager for owner `/ai` self-commands
 * and owner reaction-triggered replies:
 *   - For `/ai` (skipAddProcessingReaction=false): add `OnIt` on start, then remove `OnIt` and add `DONE` on finish.
 *   - For reaction triggers (skipAddProcessingReaction=true): user already added `processingReaction`;
 *     on finish, remove `processingReaction` and add `doneReaction` (default `DONE`).
 *   - On dispatch failure: remove `processingReaction` only.
 * Tracks plugin-added reactions so WS echo pushes never re-trigger reaction-based replies.
 * Idempotent per msgId so multiple finish signals never duplicate API calls.
 */
export class SelfCommandReactionTracker {
  private byMsgId = new Map<string, TrackedSelfCommand>();
  private byGroupKey = new Map<string, string>();
  private byAgentId = new Map<string, string>();
  private pluginAddedReactions = new Map<string, number>();
  private ops: ReactionOps;

  constructor(ops?: Partial<ReactionOps>) {
    this.ops = {
      addReaction: ops?.addReaction ?? addLarkReaction,
      removeReaction: ops?.removeReaction ?? removeLarkReaction,
    };
  }

  private reactionKey(msgId: string, reactionType: string): string {
    return `${msgId.trim()}::${reactionType.trim().toLowerCase()}`;
  }

  private recordPluginAdded(msgId: string, reactionType: string): void {
    const now = Date.now();
    this.pluginAddedReactions.set(this.reactionKey(msgId, reactionType), now);
    if (this.pluginAddedReactions.size > 200) {
      for (const [k, ts] of this.pluginAddedReactions.entries()) {
        if (now - ts > PLUGIN_ADDED_REACTION_TTL_MS) {
          this.pluginAddedReactions.delete(k);
        }
      }
    }
  }

  isPluginAddedReaction(msgId: string, reactionType: string): boolean {
    const key = this.reactionKey(msgId, reactionType);
    const ts = this.pluginAddedReactions.get(key);
    if (!ts) return false;
    if (Date.now() - ts > PLUGIN_ADDED_REACTION_TTL_MS) {
      this.pluginAddedReactions.delete(key);
      return false;
    }
    return true;
  }

  hasActive(msgId: string): boolean {
    return this.byMsgId.has(msgId.trim());
  }

  async markProcessing(params: {
    msgId: string;
    groupKey: string;
    agentId?: string;
    paths: ResolvedPaths;
    region: string;
    triggerReaction?: string;
    processingReaction?: string;
    doneReaction?: string;
    skipAddProcessingReaction?: boolean;
  }): Promise<void> {
    const msgId = params.msgId.trim();
    if (!msgId) return;
    const triggerReaction = params.triggerReaction?.trim() || "";
    const processingReaction = params.processingReaction?.trim() || SELF_COMMAND_PROCESSING_REACTION;
    const doneReaction = params.doneReaction?.trim() || SELF_COMMAND_DONE_REACTION;
    const entry: TrackedSelfCommand = {
      msgId,
      groupKey: params.groupKey,
      agentId: params.agentId?.trim() || "",
      processingReaction,
      doneReaction,
      startedAt: Date.now(),
    };
    this.byMsgId.set(msgId, entry);
    if (entry.groupKey) this.byGroupKey.set(entry.groupKey, msgId);
    if (entry.agentId) this.byAgentId.set(entry.agentId, msgId);

    if (
      triggerReaction &&
      triggerReaction.toLowerCase() !== processingReaction.toLowerCase()
    ) {
      await this.ops
        .removeReaction(params.paths, params.region, msgId, triggerReaction)
        .catch(() => {});
    }

    if (params.skipAddProcessingReaction) {
      return;
    }

    this.recordPluginAdded(msgId, processingReaction);
    const res = await this.ops.addReaction(
      params.paths,
      params.region,
      msgId,
      processingReaction,
    );
    if (!res.ok) {
      console.warn(
        `[lark-inbox] failed to add ${processingReaction} reaction to msg ${msgId}: ${res.output}`,
      );
    }
  }

  attachAgent(msgId: string, agentId: string): void {
    const trimmedMsg = msgId.trim();
    const trimmedAgent = agentId.trim();
    if (!trimmedMsg || !trimmedAgent) return;
    const entry = this.byMsgId.get(trimmedMsg);
    if (!entry) return;
    entry.agentId = trimmedAgent;
    this.byAgentId.set(trimmedAgent, trimmedMsg);
  }

  private take(msgId: string): TrackedSelfCommand | null {
    const entry = this.byMsgId.get(msgId);
    if (!entry) return null;
    this.byMsgId.delete(msgId);
    if (entry.groupKey && this.byGroupKey.get(entry.groupKey) === msgId) {
      this.byGroupKey.delete(entry.groupKey);
    }
    if (entry.agentId && this.byAgentId.get(entry.agentId) === msgId) {
      this.byAgentId.delete(entry.agentId);
    }
    return entry;
  }

  async markDoneByMsgId(msgId: string, paths: ResolvedPaths, region: string): Promise<boolean> {
    const entry = this.take(msgId.trim());
    if (!entry) return false;
    if (entry.processingReaction.toLowerCase() !== entry.doneReaction.toLowerCase()) {
      await this.ops
        .removeReaction(paths, region, entry.msgId, entry.processingReaction)
        .catch(() => {});
    }
    this.recordPluginAdded(entry.msgId, entry.doneReaction);
    const doneRes = await this.ops.addReaction(paths, region, entry.msgId, entry.doneReaction);
    if (!doneRes.ok) {
      console.warn(
        `[lark-inbox] failed to add ${entry.doneReaction} reaction to msg ${entry.msgId}: ${doneRes.output}`,
      );
    }
    return true;
  }

  async markDoneByGroupKey(groupKey: string, paths: ResolvedPaths, region: string): Promise<boolean> {
    const msgId = this.byGroupKey.get(groupKey);
    if (!msgId) return false;
    return this.markDoneByMsgId(msgId, paths, region);
  }

  async markDoneByAgentId(agentId: string, paths: ResolvedPaths, region: string): Promise<boolean> {
    const msgId = this.byAgentId.get(agentId.trim());
    if (!msgId) return false;
    return this.markDoneByMsgId(msgId, paths, region);
  }

  async clearOnFailure(msgId: string, paths: ResolvedPaths, region: string): Promise<boolean> {
    const entry = this.take(msgId.trim());
    if (!entry) return false;
    await this.ops
      .removeReaction(paths, region, entry.msgId, entry.processingReaction)
      .catch(() => {});
    return true;
  }
}
