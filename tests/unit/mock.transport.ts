import type {PlayerRole, RoomState} from '../../src/core/types';
import {normalizeRoomState} from '../../src/network/firebase.transport';
import type {
  RoomSnapshotListener,
  TransportAdapter,
  TransportMode,
} from '../../src/network/transport.interface';

export class MockTransport implements TransportAdapter {
  public readonly mode: TransportMode = 'mock';
  private readonly rooms = new Map<string, RoomState>();
  private readonly listeners = new Map<string, Set<RoomSnapshotListener>>();

  private clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }

  private emit(roomCode: string): void {
    const code = roomCode.toUpperCase();
    const room = this.rooms.get(code) ?? null;
    const set = this.listeners.get(code);
    if (!set) {
      return;
    }
    for (const listener of set) {
      listener(room ? this.clone(room) : null);
    }
  }

  public async getRoom(roomCode: string): Promise<RoomState | null> {
    const room = this.rooms.get(roomCode.toUpperCase());
    return room ? this.clone(room) : null;
  }

  public async setRoom(roomCode: string, state: RoomState): Promise<void> {
    const code = roomCode.toUpperCase();
    this.rooms.set(code, this.clone(state));
    this.emit(code);
  }

  public async updateRoom(roomCode: string, patch: Record<string, unknown>): Promise<void> {
    const code = roomCode.toUpperCase();
    const existing = this.rooms.get(code);
    if (!existing) {
      return;
    }
    const clone = this.clone(existing) as unknown as Record<string, unknown>;
    for (const [pathStr, val] of Object.entries(patch)) {
      const segments = pathStr.split('/').filter(Boolean);
      let cursor: Record<string, unknown> = clone;
      for (let i = 0; i < segments.length - 1; i += 1) {
        const seg = segments[i];
        if (!cursor[seg] || typeof cursor[seg] !== 'object') {
          cursor[seg] = {};
        }
        cursor = cursor[seg] as Record<string, unknown>;
      }
      const last = segments[segments.length - 1];
      if (last !== undefined) {
        cursor[last] = this.clone(val);
      }
    }
    const normalized = normalizeRoomState(clone);
    if (normalized) {
      this.rooms.set(code, normalized);
      this.emit(code);
    }
  }

  public async deleteRoom(roomCode: string): Promise<void> {
    const code = roomCode.toUpperCase();
    this.rooms.delete(code);
    this.emit(code);
  }

  public subscribeRoom(roomCode: string, listener: RoomSnapshotListener): () => void {
    const code = roomCode.toUpperCase();
    if (!this.listeners.has(code)) {
      this.listeners.set(code, new Set());
    }
    this.listeners.get(code)!.add(listener);
    const current = this.rooms.get(code) ?? null;
    listener(current ? this.clone(current) : null);
    return () => {
      this.listeners.get(code)?.delete(listener);
    };
  }

  public async registerPresence(
    roomCode: string,
    role: PlayerRole,
    _playerId: string,
  ): Promise<() => void> {
    await this.updateRoom(roomCode, {
      [`players/${role}/connected`]: true,
      [`players/${role}/disconnectedAt`]: null,
    });
    return () => {
      // Cleanup no-op in memory mock.
    };
  }

  public async simulateDisconnect(
    roomCode: string,
    role: PlayerRole,
    timestamp: number = Date.now(),
  ): Promise<void> {
    await this.updateRoom(roomCode, {
      [`players/${role}/connected`]: false,
      [`players/${role}/disconnectedAt`]: timestamp,
      updatedAt: timestamp,
    });
  }
}
