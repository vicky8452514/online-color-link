import type {PlayerRole, RoomState} from '../core/types';

export type TransportMode = 'firebase' | 'local-relay' | 'mock';

export type RoomSnapshotListener = (room: RoomState | null) => void;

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
  /** Present when the transport can host a single-player room (`room.bot` set) on this device. */
  hostBotRoom?(room: RoomState): Promise<void>;
  dispose?: () => void;
}
