import type {PlayerRole, RoomState} from '../../src/core/types';
import {normalizeRoomState} from '../../src/network/firebase.transport';
import {
  claimTransition,
  countPresence,
  publishTransition,
  refreshTransition,
  removeTransition,
  type MatchmakingTransport,
  type PresenceCounts,
  type PresenceEntry,
  type QueueTicket,
  type RoomSnapshotListener,
  type TransportAdapter,
  type TransportMode,
} from '../../src/network/transport.interface';

export class MockQueue implements MatchmakingTransport {
  public readonly tickets = new Map<string, QueueTicket>();
  public readonly presence = new Map<string, PresenceEntry>();
  private readonly countListeners = new Set<(counts: PresenceCounts) => void>();

  constructor(private readonly now: () => number) {}

  private apply(
    bucket: string,
    update: (current: QueueTicket | null) => QueueTicket | null | undefined,
  ): QueueTicket | null {
    const next = update(this.tickets.get(bucket) ?? null);
    if (next === null) {
      this.tickets.delete(bucket);
    } else if (next) {
      this.tickets.set(bucket, next);
    }
    return next ?? null;
  }

  public async claimTicket(bucket: string, claimerId: string): Promise<QueueTicket | null> {
    return this.apply(bucket, (current) => claimTransition(current, claimerId, this.now()));
  }

  public async publishTicket(bucket: string, uid: string, roomCode: string): Promise<boolean> {
    return !!this.apply(bucket, (current) => publishTransition(current, uid, roomCode, this.now()));
  }

  public async refreshTicket(bucket: string, roomCode: string): Promise<QueueTicket | null> {
    return this.apply(bucket, (current) => refreshTransition(current, roomCode, this.now()));
  }

  public async removeTicket(bucket: string, roomCode: string): Promise<void> {
    this.apply(bucket, (current) => removeTransition(current, roomCode));
  }

  public async setPresence(uid: string, state: PresenceEntry['state'] | null): Promise<void> {
    if (state) {
      this.presence.set(uid, {state, updatedAt: this.now()});
    } else {
      this.presence.delete(uid);
    }
    for (const listener of this.countListeners) {
      listener(this.counts());
    }
  }

  private counts(): PresenceCounts {
    return countPresence(Object.fromEntries(this.presence));
  }

  public subscribePresenceCounts(listener: (counts: PresenceCounts) => void): () => void {
    this.countListeners.add(listener);
    listener(this.counts());
    return () => {
      this.countListeners.delete(listener);
    };
  }
}

export class MockTransport implements TransportAdapter {
  public readonly mode: TransportMode = 'mock';
  public readonly matchmaking: MockQueue;
  private readonly rooms = new Map<string, RoomState>();
  private readonly listeners = new Map<string, Set<RoomSnapshotListener>>();

  private readonly ephemeralRooms = new Set<string>();

  public async removeRoomOnDisconnect(roomCode: string, enabled: boolean): Promise<void> {
    if (enabled) {
      this.ephemeralRooms.add(roomCode.toUpperCase());
    } else {
      this.ephemeralRooms.delete(roomCode.toUpperCase());
    }
  }

  constructor(now: () => number = () => Date.now()) {
    this.matchmaking = new MockQueue(now);
  }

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
    if (role === 'host' && this.ephemeralRooms.has(roomCode.toUpperCase())) {
      await this.deleteRoom(roomCode);
      return;
    }
    await this.updateRoom(roomCode, {
      [`players/${role}/connected`]: false,
      [`players/${role}/disconnectedAt`]: timestamp,
      updatedAt: timestamp,
    });
  }
}
