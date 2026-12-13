import {AI_CONFIG} from '../config/ai.config';
import type {
  BotAction,
  BotEngine,
  BotReply,
  BotRequest,
  BotRequestEnvelope,
  BotResponseEnvelope,
  DecideRequest,
} from '../core/ai/ai.interface';
import {selectBoardPreset} from '../config/boards.config';
import {botTimeLimitMs, handleBotRequest, timeoutReply} from '../core/ai/bot';
import type {SolveResult, SolverBoard} from '../core/ai/solver';
import {
  callImpossible,
  concedeGame,
  createRematchGameState,
  forfeitProof,
  getOpponent,
  placeTurnPieces,
  submitProof,
} from '../core/rules';
import type {BotSeat, GameState, PlayerRole, ProofPaths, RoomState} from '../core/types';
import type {
  MatchmakingTransport,
  RoomSnapshotListener,
  TransportAdapter,
  TransportMode,
} from './transport.interface';

/** The part of the browser Worker API the engine uses, so tests can pass a fake. */
export interface BotWorkerLike {
  onmessage: ((event: {readonly data: BotResponseEnvelope}) => void) | null;
  onerror: ((event: unknown) => void) | null;
  postMessage(message: BotRequestEnvelope): void;
  terminate(): void;
}

export function createBrowserBotWorker(): BotWorkerLike | null {
  if (typeof Worker === 'undefined') {
    return null;
  }
  try {
    return new Worker(new URL('../core/ai/bot.worker.ts', import.meta.url), {
      type: 'module',
    }) as unknown as BotWorkerLike;
  } catch {
    return null;
  }
}

interface PendingRequest {
  readonly request: BotRequest;
  readonly resolve: (reply: BotReply) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Sends bot work to a Web Worker so long searches never freeze the page. A worker that misses
 * a request's time limit (plus a grace period) is terminated and replaced, and the request gets
 * the safe "claim nothing" reply. Without worker support the work runs on the main thread.
 */
export class WorkerBotEngine implements BotEngine {
  private worker: BotWorkerLike | null = null;
  private workerUnavailable = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();

  constructor(
    private readonly createWorker: () => BotWorkerLike | null = createBrowserBotWorker,
    private readonly graceMs: number = AI_CONFIG.worker.hardTimeoutGraceMs,
  ) {}

  public run(request: BotRequest): Promise<BotReply> {
    const worker = this.ensureWorker();
    if (!worker) {
      return new Promise((resolve) => {
        setTimeout(() => resolve(handleBotRequest(request)), 0);
      });
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.replaceStuckWorker(), request.timeLimitMs + this.graceMs);
      this.pending.set(id, {request, resolve, timer});
      worker.postMessage({id, request});
    });
  }

  public async solve(
    board: SolverBoard,
    timeLimitMs: number,
    hint?: ProofPaths,
  ): Promise<SolveResult> {
    const reply = await this.run({kind: 'solve', board, timeLimitMs, hint});
    return reply.kind === 'solve' ? reply.result : {status: 'unknown', nodes: 0};
  }

  public async decide(request: Omit<DecideRequest, 'kind' | 'timeLimitMs'>): Promise<BotAction> {
    const timeLimitMs = botTimeLimitMs(request.state, request.role, request.difficulty);
    const reply = await this.run({...request, kind: 'decide', timeLimitMs});
    return reply.kind === 'decide' ? reply.action : {type: 'wait'};
  }

  public dispose(): void {
    this.stopWorker((pending) => timeoutReply(pending.request));
  }

  private ensureWorker(): BotWorkerLike | null {
    if (this.worker || this.workerUnavailable) {
      return this.worker;
    }
    const worker = this.createWorker();
    if (!worker) {
      this.workerUnavailable = true;
      return null;
    }
    worker.onmessage = (event) => this.handleResponse(event.data);
    // A worker script that cannot load is not retried: finish its work here instead.
    worker.onerror = () => {
      this.workerUnavailable = true;
      this.stopWorker((pending) => handleBotRequest(pending.request));
    };
    this.worker = worker;
    return worker;
  }

  private handleResponse(response: BotResponseEnvelope): void {
    const pending = this.pending.get(response.id);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.pending.delete(response.id);
    pending.resolve('reply' in response ? response.reply : timeoutReply(pending.request));
  }

  private replaceStuckWorker(): void {
    this.stopWorker((pending) => timeoutReply(pending.request));
  }

  private stopWorker(settle: (pending: PendingRequest) => BotReply): void {
    this.worker?.terminate();
    this.worker = null;
    const unsettled = [...this.pending.values()];
    this.pending.clear();
    for (const pending of unsettled) {
      clearTimeout(pending.timer);
      pending.resolve(settle(pending));
    }
  }
}

function cloneRoom(room: RoomState): RoomState {
  return JSON.parse(JSON.stringify(room)) as RoomState;
}

/** Applies a slash-path patch the same way the online transports do. */
function patchRoom(room: RoomState, patch: Record<string, unknown>): RoomState {
  const copy = cloneRoom(room) as unknown as Record<string, unknown>;
  for (const [path, value] of Object.entries(patch)) {
    const segments = path.split('/').filter(Boolean);
    let cursor = copy;
    for (const segment of segments.slice(0, -1)) {
      if (!cursor[segment] || typeof cursor[segment] !== 'object') {
        cursor[segment] = {};
      }
      cursor = cursor[segment] as Record<string, unknown>;
    }
    const last = segments[segments.length - 1];
    if (last !== undefined) {
      cursor[last] = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    }
  }
  return copy as unknown as RoomState;
}

/** Identifies one decision point, so the computer acts once per turn. */
function turnKey(game: GameState): string {
  return [game.phase, game.turnCount, game.phaseStartedAt, game.currentTurn, game.defender].join('|');
}

type RuleResult = {readonly ok: true; readonly state: GameState} | {readonly ok: false};

/** Plays the computer's seat in one local room through the same rules the online game uses. */
class BotDriver {
  private witness: ProofPaths | null = null;
  private handledKey: string | null = null;
  private seed = 1;
  private stopped = false;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    private readonly rooms: BotRoomTransport,
    private readonly code: string,
    private readonly seat: BotSeat,
    private readonly engine: BotEngine,
    private readonly now: () => number,
    private readonly minThinkMs: number,
  ) {}

  public stop(): void {
    this.stopped = true;
    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }

  public onRoom(room: RoomState | null): void {
    if (this.stopped) {
      return;
    }
    if (!room || room.players[getOpponent(this.seat.role)]?.left) {
      // The player left: the room has no further use.
      this.stop();
      setTimeout(() => void this.rooms.deleteRoom(this.code), 0);
      return;
    }
    const {game} = room;
    const {role} = this.seat;
    if (game.phase === 'finished') {
      if (room.rematchVotes[role] === 'pending') {
        this.once(`vote|${game.phaseStartedAt}`, () => this.voteRematch());
      }
      return;
    }
    const isMyMove =
      (game.phase === 'placement' && game.currentTurn === role) ||
      (game.phase === 'proof' && game.defender === role);
    if (isMyMove) {
      const key = turnKey(game);
      this.once(key, () => this.think(game, key));
    }
  }

  private once(key: string, run: () => Promise<void>): void {
    if (this.handledKey !== key) {
      this.handledKey = key;
      void run();
    }
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        resolve();
      }, ms);
      this.timers.add(timer);
    });
  }

  /** The room as it is now, or null when the driver stopped or the turn has moved on. */
  private async current(key?: string): Promise<RoomState | null> {
    if (this.stopped) {
      return null;
    }
    const room = await this.rooms.getRoom(this.code);
    if (!room || (key !== undefined && turnKey(room.game) !== key)) {
      return null;
    }
    return room;
  }

  private async think(game: GameState, key: string): Promise<void> {
    const request = {
      state: game,
      role: this.seat.role,
      difficulty: this.seat.difficulty,
      witness: this.witness,
      seed: this.seed,
    };
    this.seed += 1;
    const [action] = await Promise.all([this.engine.decide(request), this.wait(this.minThinkMs)]);
    const room = await this.current(key);
    if (!room) {
      return;
    }
    let next = this.applyAction(room.game, action);
    if (!next.ok) {
      // Never leave the player waiting: try the cheap fallback, then concede.
      const fallback = timeoutReply({...request, kind: 'decide', timeLimitMs: 0});
      next = fallback.kind === 'decide' ? this.applyAction(room.game, fallback.action) : next;
    }
    if (!next.ok) {
      next = concedeGame(room.game, this.seat.role, this.now());
    }
    if (!next.ok) {
      return;
    }
    const finished = next.state.phase === 'finished';
    await this.rooms.updateRoom(this.code, {
      game: next.state,
      ...(finished ? {rematchVotes: {host: 'pending', guest: 'pending'}} : {}),
      updatedAt: this.now(),
    });
  }

  private applyAction(game: GameState, action: BotAction): RuleResult {
    const {role} = this.seat;
    const now = this.now();
    switch (action.type) {
      case 'place': {
        const result = placeTurnPieces(game, role, action.placements, now);
        if (result.ok) {
          this.witness = action.witness;
        }
        return result;
      }
      case 'callImpossible':
        return callImpossible(game, role, now);
      case 'submitProof':
        return submitProof(game, role, action.paths, now);
      case 'forfeitProof':
        return forfeitProof(game, role, now);
      case 'wait':
        return {ok: false};
    }
  }

  /** The computer always agrees to a rematch; it starts the game if the player voted first. */
  private async voteRematch(): Promise<void> {
    const room = await this.current();
    if (!room || room.game.phase !== 'finished') {
      return;
    }
    const {role} = this.seat;
    const playerVote = room.rematchVotes[getOpponent(role)];
    const now = this.now();
    if (playerVote === 'exit') {
      return;
    }
    if (playerVote === 'rematch') {
      await this.rooms.updateRoom(this.code, {
        game: createRematchGameState(room.game, selectBoardPreset(room.boardSelection), now),
        rematchVotes: {host: 'pending', guest: 'pending'},
        updatedAt: now,
      });
      return;
    }
    await this.rooms.updateRoom(this.code, {[`rematchVotes/${role}`]: 'rematch', updatedAt: now});
  }
}

export interface BotRoomOptions {
  readonly minThinkMs?: number;
  readonly now?: () => number;
}

/**
 * Wraps the online transport. Single-player rooms live in memory on this device, with a
 * driver that plays the computer's seat; every other room goes to the wrapped transport.
 */
export class BotRoomTransport implements TransportAdapter {
  private readonly rooms = new Map<string, RoomState>();
  private readonly localCodes = new Set<string>();
  private readonly listeners = new Map<string, Set<RoomSnapshotListener>>();
  private readonly drivers = new Map<string, BotDriver>();
  private readonly minThinkMs: number;
  private readonly now: () => number;

  constructor(
    private readonly network: TransportAdapter,
    private readonly engine: BotEngine = new WorkerBotEngine(),
    options: BotRoomOptions = {},
  ) {
    this.minThinkMs = options.minThinkMs ?? AI_CONFIG.minThinkMs;
    this.now = options.now ?? (() => Date.now());
  }

  public get mode(): TransportMode {
    return this.network.mode;
  }

  public get matchmaking(): MatchmakingTransport | undefined {
    return this.network.matchmaking;
  }

  public async resolvePlayerId(): Promise<string | null> {
    return (await this.network.resolvePlayerId?.()) ?? null;
  }

  public async removeRoomOnDisconnect(roomCode: string, enabled: boolean): Promise<void> {
    if (!this.isLocal(roomCode)) {
      await this.network.removeRoomOnDisconnect?.(roomCode, enabled);
    }
  }

  public async hostBotRoom(room: RoomState): Promise<void> {
    if (!room.bot) {
      throw new Error('A single-player room needs a bot seat.');
    }
    const code = room.roomCode.toUpperCase();
    this.drivers.get(code)?.stop();
    this.localCodes.add(code);
    this.rooms.set(code, cloneRoom(room));
    this.drivers.set(
      code,
      new BotDriver(this, code, room.bot, this.engine, this.now, this.minThinkMs),
    );
    this.emit(code);
  }

  private isLocal(roomCode: string): boolean {
    return this.localCodes.has(roomCode.toUpperCase());
  }

  private emit(code: string): void {
    const room = this.rooms.get(code) ?? null;
    for (const listener of this.listeners.get(code) ?? []) {
      listener(room ? cloneRoom(room) : null);
    }
    this.drivers.get(code)?.onRoom(room ? cloneRoom(room) : null);
  }

  public async getRoom(roomCode: string): Promise<RoomState | null> {
    if (!this.isLocal(roomCode)) {
      return this.network.getRoom(roomCode);
    }
    const room = this.rooms.get(roomCode.toUpperCase());
    return room ? cloneRoom(room) : null;
  }

  public async setRoom(roomCode: string, state: RoomState): Promise<void> {
    if (!this.isLocal(roomCode)) {
      return this.network.setRoom(roomCode, state);
    }
    const code = roomCode.toUpperCase();
    this.rooms.set(code, cloneRoom(state));
    this.emit(code);
  }

  public async updateRoom(roomCode: string, patch: Record<string, unknown>): Promise<void> {
    if (!this.isLocal(roomCode)) {
      return this.network.updateRoom(roomCode, patch);
    }
    const code = roomCode.toUpperCase();
    const existing = this.rooms.get(code);
    if (existing) {
      this.rooms.set(code, patchRoom(existing, patch));
      this.emit(code);
    }
  }

  public async deleteRoom(roomCode: string): Promise<void> {
    if (!this.isLocal(roomCode)) {
      return this.network.deleteRoom(roomCode);
    }
    const code = roomCode.toUpperCase();
    this.drivers.get(code)?.stop();
    this.drivers.delete(code);
    if (this.rooms.delete(code)) {
      this.emit(code);
    }
  }

  public subscribeRoom(roomCode: string, listener: RoomSnapshotListener): () => void {
    if (!this.isLocal(roomCode)) {
      return this.network.subscribeRoom(roomCode, listener);
    }
    const code = roomCode.toUpperCase();
    const set = this.listeners.get(code) ?? new Set<RoomSnapshotListener>();
    set.add(listener);
    this.listeners.set(code, set);
    const room = this.rooms.get(code);
    listener(room ? cloneRoom(room) : null);
    return () => {
      set.delete(listener);
    };
  }

  public async registerPresence(
    roomCode: string,
    role: PlayerRole,
    playerId: string,
  ): Promise<() => void> {
    if (!this.isLocal(roomCode)) {
      return this.network.registerPresence(roomCode, role, playerId);
    }
    // Both seats of a local room are always present.
    return () => {};
  }

  public dispose(): void {
    for (const driver of this.drivers.values()) {
      driver.stop();
    }
    this.drivers.clear();
    this.engine.dispose();
    this.network.dispose?.();
  }
}
