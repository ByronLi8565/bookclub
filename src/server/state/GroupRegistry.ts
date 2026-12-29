import * as Record from "effect/Record";
import { ServerOwnedAgent } from "./serverOwnedAgent.ts";
import type { Env } from "../env.ts";

export interface RegistryState {
  /** Slug claims from before public ids. Never written now, but still read so
   *  backups and deletions reach Groups registered under the old scheme. */
  names?: Record<string, string>;
  publicIds?: Record<string, string>;
}

export class GroupRegistry extends ServerOwnedAgent<Env, RegistryState> {
  initialState: RegistryState = { publicIds: {} };

  reservePublicId(publicId: string, groupId: string): boolean {
    const publicIds = this.state.publicIds ?? {};
    const existing = publicIds[publicId];
    if (existing !== undefined && existing !== groupId) return false;
    this.patchState({ publicIds: { ...publicIds, [publicId]: groupId } });
    return true;
  }

  resolvePublicId(publicId: string): string | null {
    const publicIds = this.state.publicIds ?? {};
    return Object.hasOwn(publicIds, publicId) ? publicIds[publicId]! : null;
  }

  releaseGroup(groupId: string): void {
    const others = (ids: Record<string, string> = {}) => Record.filter(ids, (id) => id !== groupId);
    this.patchState({ names: others(this.state.names), publicIds: others(this.state.publicIds) });
  }

  exportState(): RegistryState {
    return this.state;
  }

  importState(state: RegistryState): void {
    this.setState(state);
  }
}
