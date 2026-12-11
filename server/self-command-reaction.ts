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
  startedAt: number;
}

/**
 * Deterministic reaction lifecycle manager for owner `/ai` self-commands
 * when `selfCommandAutoRecall` is disabled:
 *   - On start: add `OnIt` reaction to the `/ai` command message.
 *   - On finish (draft sent/reacted/ignored or agent turn ended): remove `OnIt` and add `DONE`.
 *   - On dispatch failure: remove `OnIt` only.
 * Idempotent per msgId so multiple finish signals never duplicate API calls.
 */
export class SelfCommandReactionTracker {
  private byMsgId = new Map<string, TrackedSelfCommand>();
  private byGroupKey = new Map<string, string>();
  private byAgentId = new Map<string, string>();
  private ops: ReactionOps;

  constructor(ops?: Partial<ReactionOps>) {
    this.ops = {
      addReaction: ops?.addReaction ?? addLarkReaction,
      removeReaction: ops?.removeReaction ?? removeLarkReaction,
    };
  }

  hasActive(msgId: string): boolean {
    return this.byMsgId.has(msgId);
  }

  async markProcessing(params: {
    msgId: string;
    groupKey: string;
    agentId?: string;
    paths: ResolvedPaths;
    region: string;
  }): Promise<void> {
    const msgId = params.msgId.trim();
    if (!msgId) return;
    const entry: TrackedSelfCommand = {
      msgId,
      groupKey: params.groupKey,
      agentId: params.agentId?.trim() || "",
      startedAt: Date.now(),
    };
    this.byMsgId.set(msgId, entry);
    if (entry.groupKey) this.byGroupKey.set(entry.groupKey, msgId);
    if (entry.agentId) this.byAgentId.set(entry.agentId, msgId);

    const res = await this.ops.addReaction(
      params.paths,
      params.region,
      msgId,
      SELF_COMMAND_PROCESSING_REACTION,
    );
    if (!res.ok) {
      console.warn(
        `[lark-inbox] failed to add ${SELF_COMMAND_PROCESSING_REACTION} reaction to /ai msg ${msgId}: ${res.output}`,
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
    await this.ops
      .removeReaction(paths, region, entry.msgId, SELF_COMMAND_PROCESSING_REACTION)
      .catch(() => {});
    const doneRes = await this.ops.addReaction(paths, region, entry.msgId, SELF_COMMAND_DONE_REACTION);
    if (!doneRes.ok) {
      console.warn(
        `[lark-inbox] failed to add ${SELF_COMMAND_DONE_REACTION} reaction to /ai msg ${entry.msgId}: ${doneRes.output}`,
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
      .removeReaction(paths, region, entry.msgId, SELF_COMMAND_PROCESSING_REACTION)
      .catch(() => {});
    return true;
  }
}
