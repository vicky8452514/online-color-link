import {NETWORK_CONFIG} from '../config/network.config';
import type {PlayerRole, RoomState} from '../core/types';

export type TransportMode = 'firebase' | 'local-relay' | 'mock';

export type RoomSnapshotListener = (room: RoomState | null) => void;

export interface QueueTicket {
  readonly uid: string;
  readonly roomCode: string;
  readonly updatedAt: number;
  readonly claimedBy?: string;
}

export type PresenceState = 'searching' | 'playing';

export interface PresenceEntry {
  readonly state: PresenceState;
  readonly updatedAt: number;
}

export type PresenceCounts = Readonly<Record<PresenceState, number>>;

export function countPresence(entries: unknown): PresenceCounts {
  const counts = {searching: 0, playing: 0};
  for (const entry of Object.values((entries ?? {}) as Record<string, PresenceEntry | null>)) {
    if (entry?.state === 'searching' || entry?.state === 'playing') {
      counts[entry.state] += 1;
    }
  }
  return counts;
}

/*
 * Queue transitions shared by every transport. They follow the RTDB transaction convention:
 * return the next value, `null` to clear the bucket, or `undefined` to leave it untouched.
 * `now` is server time. `stamp` is what gets stored, which may be a server-side placeholder.
 */

export function isClaimable(ticket: QueueTicket | null, now: number): ticket is QueueTicket {
  return !!ticket && !ticket.claimedBy && now - ticket.updatedAt < NETWORK_CONFIG.ticketStaleMs;
}

export function claimTransition(
  current: QueueTicket | null,
  claimerId: string,
  now: number,
): QueueTicket | null | undefined {
  // An empty bucket stays empty: RTDB first runs a transaction against its local cache.
  if (!current) {
    return null;
  }
  return isClaimable(current, now) ? {...current, claimedBy: claimerId} : undefined;
}

/** Refuses to replace another room's ticket while that one can still be claimed. */
export function publishTransition(
  current: QueueTicket | null,
  uid: string,
  roomCode: string,
  now: number,
  stamp: number = now,
): QueueTicket | undefined {
  if (isClaimable(current, now) && current.roomCode !== roomCode) {
    return undefined;
  }
  return {uid, roomCode, updatedAt: stamp};
}

export function refreshTransition(
  current: QueueTicket | null,
  roomCode: string,
  stamp: number,
): QueueTicket | null | undefined {
  if (!current) {
    return null;
  }
  return current.roomCode === roomCode ? {...current, updatedAt: stamp} : undefined;
}

export function removeTransition(
  current: QueueTicket | null,
  roomCode: string,
): null | undefined {
  return !current || current.roomCode === roomCode ? null : undefined;
}

/** Random-matchmaking queue (one ticket per bucket) and online presence. */
export interface MatchmakingTransport {
  /** Claims the waiting ticket; resolves to null when there is none or another player won. */
  claimTicket(bucket: string, claimerId: string): Promise<QueueTicket | null>;
  /** Resolves to false when another player's ticket is waiting in the bucket. */
  publishTicket(bucket: string, uid: string, roomCode: string): Promise<boolean>;
  /** Keeps the caller's ticket fresh; resolves to null when it is no longer in the bucket. */
  refreshTicket(bucket: string, roomCode: string): Promise<QueueTicket | null>;
  removeTicket(bucket: string, roomCode: string): Promise<void>;
  /** `null` removes the entry. */
  setPresence(uid: string, state: PresenceState | null): Promise<void>;
  subscribePresenceCounts(listener: (counts: PresenceCounts) => void): () => void;
}

export interface TransportAdapter {
  readonly mode: TransportMode;
  getRoom(roomCode: string): Promise<RoomState | null>;
  setRoom(roomCode: string, state: RoomState): Promise<void>;
  updateRoom(roomCode: string, patch: Record<string, unknown>): Promise<void>;
  deleteRoom(roomCode: string): Promise<void>;
  subscribeRoom(roomCode: string, listener: RoomSnapshotListener): () => void;
  registerPresence(roomCode: string, role: PlayerRole, playerId: string): Promise<() => void>;
  /** Present when the backend issues player identities; resolves to null when it cannot. */
  resolvePlayerId?(): Promise<string | null>;
  /** Present when the transport supports random matchmaking. */
  readonly matchmaking?: MatchmakingTransport;
  /**
   * While enabled, the room is deleted if this client disconnects. Meant for a matchmaking
   * room that nobody has joined; call after `registerPresence`.
   */
  removeRoomOnDisconnect?(roomCode: string, enabled: boolean): Promise<void>;
  /** Present when the transport can host a single-player room (`room.bot` set) on this device. */
  hostBotRoom?(room: RoomState): Promise<void>;
  dispose?: () => void;
}
