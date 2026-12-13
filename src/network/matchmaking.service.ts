import {NETWORK_CONFIG} from '../config/network.config';
import type {BotDifficulty} from '../core/ai/ai.interface';
import type {RoomState} from '../core/types';
import type {RoomService} from './room.service';
import type {MatchmakingTransport, PresenceCounts, TransportAdapter} from './transport.interface';

export type MatchmakingState =
  | 'idle'
  | 'searching'
  /** Still searching; the player is asked whether to play the computer instead. */
  | 'prompt'
  | 'matched'
  | 'failed';

export interface Scheduler {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const REAL_SCHEDULER: Scheduler = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Pairs two players who did not exchange a room code: claim the waiting player's ticket, or
 * open a room and wait with a ticket of one's own.
 */
export class MatchmakingService {
  private state: MatchmakingState = 'idle';
  private readonly listeners = new Set<(state: MatchmakingState) => void>();
  /** Bumped by start and cancel, so that work belonging to an older search stops. */
  private generation = 0;
  private flow: Promise<void> = Promise.resolve();
  private playerName = '';
  private playerId = '';
  private fallbackId = '';
  /** Room code of this player's waiting room, while there is one. */
  private waitingCode: string | null = null;
  private claimedSince: number | null = null;
  private lostSince: number | null = null;
  private promptTimer: unknown = null;
  private refreshTimer: unknown = null;
  private stopWatching: (() => void) | null = null;

  constructor(
    private readonly transport: TransportAdapter,
    private readonly rooms: RoomService,
    private readonly scheduler: Scheduler = REAL_SCHEDULER,
  ) {}

  public getState(): MatchmakingState {
    return this.state;
  }

  public isAvailable(): boolean {
    return NETWORK_CONFIG.matchmakingEnabled && !!this.transport.matchmaking;
  }

  /** True from the start of a search until it is matched, cancelled or has failed. */
  public isSearching(): boolean {
    return this.state === 'searching' || this.state === 'prompt';
  }

  public subscribe(listener: (state: MatchmakingState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  /**
   * Online players by state. The database is only contacted while subscribed, so call this
   * when the matchmaking panel opens and the returned function when it closes.
   */
  public subscribeCounts(listener: (counts: PresenceCounts) => void): () => void {
    let closed = false;
    let unsubscribe: (() => void) | undefined;
    // Signed in first, because the database rules only let players read presence.
    void Promise.resolve(this.transport.resolvePlayerId?.()).then(() => {
      if (!closed) {
        unsubscribe = this.transport.matchmaking?.subscribePresenceCounts(listener);
      }
    });
    return () => {
      closed = true;
      unsubscribe?.();
    };
  }

  public async start(playerName: string): Promise<void> {
    if (this.isSearching()) {
      return;
    }
    this.stopTimers();
    const generation = ++this.generation;
    this.playerName = playerName;
    this.setState('searching');
    this.startPromptTimer();
    await this.enqueue(generation, (queue) => this.search(queue, generation));
  }

  public keepWaiting(): void {
    if (this.state !== 'prompt') {
      return;
    }
    this.setState('searching');
    this.startPromptTimer();
  }

  public async cancel(): Promise<void> {
    if (!this.isSearching()) {
      return;
    }
    this.generation += 1;
    this.stopTimers();
    this.setState('idle');
    await this.releaseSearch();
  }

  /** Gives up the search and starts a single-player game instead. */
  public async playComputer(botName: string, difficulty: BotDifficulty): Promise<boolean> {
    if (!this.isSearching()) {
      return false;
    }
    await this.cancel();
    await this.flow;
    const result = await this.rooms.createBotRoom(
      this.playerName,
      botName,
      NETWORK_CONFIG.matchmakingBoardSelection,
      difficulty,
    );
    return result.ok;
  }

  private setState(state: MatchmakingState): void {
    this.state = state;
    for (const listener of this.listeners) {
      listener(state);
    }
  }

  private startPromptTimer(): void {
    this.scheduler.clearTimeout(this.promptTimer);
    this.promptTimer = this.scheduler.setTimeout(() => {
      this.setState('prompt');
    }, NETWORK_CONFIG.matchPromptMs);
  }

  private stopTimers(): void {
    this.scheduler.clearTimeout(this.promptTimer);
    this.stopRoomWatch();
  }

  /** Stops looking after the waiting room, without touching the prompt timer. */
  private stopRoomWatch(): void {
    this.scheduler.clearTimeout(this.refreshTimer);
    this.stopWatching?.();
    this.stopWatching = null;
  }

  /** Runs one search step at a time, since the room service holds a single room. */
  private enqueue(
    generation: number,
    step: (queue: MatchmakingTransport) => Promise<void>,
  ): Promise<void> {
    this.flow = this.flow.then(async () => {
      if (generation !== this.generation) {
        return;
      }
      try {
        const queue = this.transport.matchmaking;
        if (!queue) {
          throw new Error('This transport has no matchmaking support.');
        }
        await step(queue);
      } catch (error) {
        console.warn('Matchmaking failed.', error);
        if (generation === this.generation) {
          this.generation += 1;
          this.stopTimers();
          this.setState('failed');
          await this.releaseSearch();
        }
      }
    });
    return this.flow;
  }

  private async search(queue: MatchmakingTransport, generation: number): Promise<void> {
    this.fallbackId ||= `p_${this.scheduler.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    this.playerId = (await this.transport.resolvePlayerId?.()) ?? this.fallbackId;

    // Every round either joins a waiting player or takes the empty bucket; losing both
    // means another player got in between, so try again.
    for (let round = 0; round < NETWORK_CONFIG.claimAttempts; round += 1) {
      if (generation !== this.generation) {
        return;
      }
      if (await this.tryJoin(queue, generation)) {
        return;
      }
      if (generation !== this.generation || (await this.tryWait(queue, generation))) {
        return;
      }
    }
    throw new Error('Could not join or open a matchmaking room.');
  }

  private async tryJoin(queue: MatchmakingTransport, generation: number): Promise<boolean> {
    for (let attempt = 0; attempt < NETWORK_CONFIG.claimAttempts; attempt += 1) {
      const ticket = await queue.claimTicket(NETWORK_CONFIG.queueBucket, this.playerId);
      if (!ticket || generation !== this.generation) {
        return false;
      }
      if (!isOpen(await this.transport.getRoom(ticket.roomCode))) {
        continue;
      }
      const joined = await this.rooms.joinRoom(ticket.roomCode, this.playerName);
      if (generation !== this.generation) {
        if (joined.ok) {
          await this.rooms.leaveRoom();
        }
        return false;
      }
      if (joined.ok) {
        await this.finishMatch(queue);
        return true;
      }
    }
    return false;
  }

  /** Resolves to false when another player's ticket took the bucket first. */
  private async tryWait(queue: MatchmakingTransport, generation: number): Promise<boolean> {
    const created = await this.rooms.createRoom(
      this.playerName,
      NETWORK_CONFIG.matchmakingBoardSelection,
      {matchmaking: true},
    );
    if (!created.ok) {
      throw new Error(created.error);
    }
    const {roomCode} = created.room;
    this.waitingCode = roomCode;
    await this.transport.removeRoomOnDisconnect?.(roomCode, true);
    if (generation !== this.generation) {
      await this.releaseSearch();
      return true;
    }
    const published = await queue.publishTicket(
      NETWORK_CONFIG.queueBucket,
      this.playerId,
      roomCode,
    );
    if (generation !== this.generation) {
      // A cancel during publishing may have run before the ticket existed.
      await queue.removeTicket(NETWORK_CONFIG.queueBucket, roomCode);
      await this.releaseSearch();
      return true;
    }
    if (!published) {
      this.waitingCode = null;
      await this.rooms.leaveRoom();
      return false;
    }
    await queue.setPresence(this.playerId, 'searching');
    if (generation !== this.generation) {
      await queue.setPresence(this.playerId, null);
      return true;
    }
    this.claimedSince = null;
    this.lostSince = null;
    this.scheduleRefresh(generation);
    this.stopWatching = this.rooms.subscribe((context) => {
      if (context?.room.roomCode === roomCode && context.room.game.phase !== 'waiting') {
        this.stopTimers();
        void this.enqueue(generation, (q) => this.finishMatch(q));
      } else if (!context && this.waitingCode === roomCode) {
        // The room was removed while this client was offline: search again.
        this.stopRoomWatch();
        this.waitingCode = null;
        void this.enqueue(generation, async (q) => {
          await q.removeTicket(NETWORK_CONFIG.queueBucket, roomCode);
          await this.search(q, generation);
        });
      }
    });
    return true;
  }

  private scheduleRefresh(generation: number): void {
    this.refreshTimer = this.scheduler.setTimeout(() => {
      void this.enqueue(generation, async (queue) => {
        const code = this.waitingCode;
        if (!code || !this.isStillWaiting()) {
          return;
        }
        try {
          if (await this.keepTicket(queue, code)) {
            this.lostSince = null;
          } else if (this.hasGivenUpOnBucket() && this.isStillWaiting()) {
            // Another waiting player holds the bucket now: go and join them.
            this.stopRoomWatch();
            this.waitingCode = null;
            await this.rooms.leaveRoom();
            await this.search(queue, generation);
            return;
          }
        } catch (error) {
          // A missed refresh is harmless until the ticket goes stale; try again next time.
          console.warn('Matchmaking ticket refresh failed.', error);
        }
        if (generation === this.generation) {
          this.scheduleRefresh(generation);
        }
      });
    }, NETWORK_CONFIG.ticketRefreshMs);
  }

  private isStillWaiting(): boolean {
    return this.rooms.getContext()?.room.game.phase === 'waiting';
  }

  /**
   * A lost ticket may have been claimed just before it was replaced, so the room stays open
   * long enough for that player to arrive.
   */
  private hasGivenUpOnBucket(): boolean {
    this.lostSince ??= this.scheduler.now();
    return this.scheduler.now() - this.lostSince >= NETWORK_CONFIG.claimTimeoutMs;
  }

  /** Refreshes or restores this player's ticket; false when the bucket is someone else's. */
  private async keepTicket(queue: MatchmakingTransport, roomCode: string): Promise<boolean> {
    const bucket = NETWORK_CONFIG.queueBucket;
    const ticket = await queue.refreshTicket(bucket, roomCode);
    if (ticket?.claimedBy) {
      this.claimedSince ??= this.scheduler.now();
      if (this.scheduler.now() - this.claimedSince < NETWORK_CONFIG.claimTimeoutMs) {
        return true;
      }
    } else if (ticket) {
      this.claimedSince = null;
      return true;
    }
    // The ticket vanished, or its claimer never arrived.
    this.claimedSince = null;
    return queue.publishTicket(bucket, this.playerId, roomCode);
  }

  private async finishMatch(queue: MatchmakingTransport): Promise<void> {
    this.stopTimers();
    const code = this.waitingCode;
    this.waitingCode = null;
    this.rooms.rememberSession();
    this.setState('matched');
    const matchedCode = this.rooms.getContext()?.room.roomCode;
    this.stopWatching = this.rooms.subscribe((context) => {
      if (context?.room.roomCode !== matchedCode) {
        this.stopTimers();
        this.setState('idle');
        void queue.setPresence(this.playerId, null).catch(() => {});
      }
    });
    // Bookkeeping only: the game is already on, so a failure here must not end the match.
    try {
      if (code) {
        await this.transport.removeRoomOnDisconnect?.(code, false);
        await queue.removeTicket(NETWORK_CONFIG.queueBucket, code);
      }
      if (this.state === 'matched') {
        await queue.setPresence(this.playerId, 'playing');
      }
    } catch (error) {
      console.warn('Matchmaking cleanup failed.', error);
    }
  }

  /** Removes this player's ticket, presence entry and waiting room. */
  private async releaseSearch(): Promise<void> {
    const queue = this.transport.matchmaking;
    const code = this.waitingCode;
    this.waitingCode = null;
    if (!code) {
      // A join or room creation still in flight cleans up after itself.
      return;
    }
    const context = this.rooms.getContext();
    const leaving = context?.room.roomCode === code ? this.rooms.leaveRoom() : Promise.resolve();
    const results = await Promise.allSettled([
      leaving,
      queue?.removeTicket(NETWORK_CONFIG.queueBucket, code),
      queue?.setPresence(this.playerId, null),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') {
        console.warn('Matchmaking cleanup failed.', result.reason);
      }
    }
  }
}

function isOpen(room: RoomState | null): boolean {
  return (
    !!room &&
    room.game.phase === 'waiting' &&
    !room.players.guest &&
    !!room.players.host?.connected &&
    !room.players.host.left
  );
}
