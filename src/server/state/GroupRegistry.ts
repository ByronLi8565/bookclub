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
    this.setState({ ...this.state, publicIds: { ...publicIds, [publicId]: groupId } });
    return true;
  }

  resolvePublicId(publicId: string): string | null {
    return this.state.publicIds?.[publicId] ?? null;
  }

  releaseGroup(groupId: string): void {
    this.setState({
      ...this.state,
      names: Object.fromEntries(
        Object.entries(this.state.names ?? {}).filter(([, id]) => id !== groupId),
      ),
      publicIds: Object.fromEntries(
        Object.entries(this.state.publicIds ?? {}).filter(([, id]) => id !== groupId),
      ),
    });
  }

  exportState(): RegistryState {
    return this.state;
  }

  importState(state: RegistryState): void {
    this.setState(state);
  }
}
