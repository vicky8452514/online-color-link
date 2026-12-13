import {selectBoardPreset} from '../config/boards.config';
import {GAME_CONFIG} from '../config/game.config';
import {NETWORK_CONFIG} from '../config/network.config';
import {
  applyDisconnectTimeout,
  applyRematchVote,
  callImpossible,
  concedeGame,
  createInitialGameState,
  createRematchGameState,
  evaluatePhaseTimeout,
  forfeitProof,
  placeTurnPieces,
  selectRandomStartingPlayer,
  startMatch,
  submitProof,
  updateProofPaths,
} from '../core/rules';
import type {BotDifficulty} from '../core/ai/ai.interface';
import type {
  PiecePlacement,
  PlayerRole,
  PlayerSlotState,
  ProofPaths,
  ProofValidationResult,
  RematchVote,
  RoomState,
} from '../core/types';
import type {TransportAdapter, TransportMode} from './transport.interface';

export interface StoredSession {
  readonly roomCode: string;
  readonly playerId: string;
  readonly role: PlayerRole;
  readonly name: string;
}

export interface RoomContext {
  readonly room: RoomState;
  readonly role: PlayerRole;
  readonly playerId: string;
}

type RoomContextListener = (context: RoomContext | null) => void;

function generateId(length: number, alphabet: string): string {
  let result = '';
  for (let i = 0; i < length; i += 1) {
    const idx = Math.floor(Math.random() * alphabet.length);
    result += alphabet[idx];
  }
  return result;
}

function generatePlayerId(): string {
  return `p_${Date.now().toString(36)}_${generateId(6, GAME_CONFIG.roomCodeAlphabet)}`;
}

export class RoomService {
  private activeRoom: RoomState | null = null;
  private activeRole: PlayerRole | null = null;
  private activePlayerId: string | null = null;
  private unsubscribeRoom: (() => void) | null = null;
  private cleanupPresence: (() => void) | null = null;
  private readonly listeners = new Set<RoomContextListener>();

  constructor(
    private readonly transport: TransportAdapter,
    private readonly nowProvider: () => number = () => Date.now(),
    private readonly rng: () => number = () => Math.random(),
  ) {}

  public get transportMode(): TransportMode {
    return this.transport.mode;
  }

  public getContext(): RoomContext | null {
    if (!this.activeRoom || !this.activeRole || !this.activePlayerId) {
      return null;
    }
    return {
      room: this.activeRoom,
      role: this.activeRole,
      playerId: this.activePlayerId,
    };
  }

  public subscribe(listener: RoomContextListener): () => void {
    this.listeners.add(listener);
    listener(this.getContext());
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    const context = this.getContext();
    for (const listener of this.listeners) {
      listener(context);
    }
  }

  public getSavedSession(): StoredSession | null {
    try {
      if (typeof window === 'undefined' || !window.sessionStorage) {
        return null;
      }
      const raw = window.sessionStorage.getItem(NETWORK_CONFIG.sessionStorageKey);
      if (!raw) {
        return null;
      }
      const parsed = JSON.parse(raw) as Partial<StoredSession>;
      if (parsed.roomCode && parsed.playerId && (parsed.role === 'host' || parsed.role === 'guest')) {
        return {
          roomCode: parsed.roomCode.toUpperCase(),
          playerId: parsed.playerId,
          role: parsed.role,
          name: parsed.name ?? '',
        };
      }
    } catch {
      // Ignore storage parsing issues.
    }
    return null;
  }

  private saveSession(session: StoredSession | null): void {
    try {
      if (typeof window === 'undefined' || !window.sessionStorage) {
        return;
      }
      if (session === null) {
        window.sessionStorage.removeItem(NETWORK_CONFIG.sessionStorageKey);
      } else {
        window.sessionStorage.setItem(NETWORK_CONFIG.sessionStorageKey, JSON.stringify(session));
      }
    } catch {
      // Ignore storage access errors.
    }
  }

  public buildInviteUrl(roomCode: string): string {
    if (typeof window === 'undefined') {
      return `?${NETWORK_CONFIG.roomQueryParam}=${roomCode}`;
    }
    const url = new URL(window.location.href);
    url.searchParams.set(NETWORK_CONFIG.roomQueryParam, roomCode.toUpperCase());
    return url.toString();
  }

  private updateBrowserUrl(roomCode: string | null): void {
    try {
      if (typeof window === 'undefined' || !window.history) {
        return;
      }
      const url = new URL(window.location.href);
      if (roomCode) {
        url.searchParams.set(NETWORK_CONFIG.roomQueryParam, roomCode.toUpperCase());
      } else {
        url.searchParams.delete(NETWORK_CONFIG.roomQueryParam);
      }
      window.history.replaceState({}, '', url.toString());
    } catch {
      // Ignore history API errors in sandboxed contexts.
    }
  }

  /** The backend identity when there is one, otherwise a random local id. */
  private async resolvePlayerId(): Promise<string> {
    return (await this.transport.resolvePlayerId?.()) ?? generatePlayerId();
  }

  public async createRoom(
    hostName: string,
    boardSelection: string,
    /** A matchmaking room is only saved for reconnects once `rememberSession` is called. */
    options: {readonly matchmaking?: boolean} = {},
  ): Promise<{readonly ok: true; readonly room: RoomState} | {readonly ok: false; readonly error: string}> {
    this.detachRoom();
    // Resolved first so that sign-in completes before any database access.
    const playerId = await this.resolvePlayerId();
    const now = this.nowProvider();
    let roomCode = generateId(GAME_CONFIG.roomCodeLength, GAME_CONFIG.roomCodeAlphabet);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const existing = await this.transport.getRoom(roomCode);
      if (!existing) {
        break;
      }
      roomCode = generateId(GAME_CONFIG.roomCodeLength, GAME_CONFIG.roomCodeAlphabet);
    }

    const preset = selectBoardPreset(boardSelection);
    const hostSlot: PlayerSlotState = {
      id: playerId,
      role: 'host',
      name: hostName.trim(),
      connected: true,
      lastSeenAt: now,
      disconnectedAt: null,
      left: false,
    };

    const startingPlayer = selectRandomStartingPlayer(this.rng);
    const room: RoomState = {
      roomCode,
      ...(options.matchmaking ? {matchmaking: true} : {}),
      createdAt: now,
      updatedAt: now,
      boardSelection,
      players: {
        host: hostSlot,
        guest: null,
      },
      game: createInitialGameState(preset, startingPlayer, now, false),
      rematchVotes: {
        host: 'pending',
        guest: 'pending',
      },
    };

    await this.transport.setRoom(roomCode, room);
    await this.attachToRoom(room, 'host', playerId, hostSlot.name, !options.matchmaking);
    return {ok: true, room};
  }

  /**
   * Starts a single-player game against the computer. The room stays on this device: it is
   * not saved for reconnects and does not appear in the address bar, so a reload ends it.
   */
  public async createBotRoom(
    hostName: string,
    botName: string,
    boardSelection: string,
    difficulty: BotDifficulty,
  ): Promise<{readonly ok: true; readonly room: RoomState} | {readonly ok: false; readonly error: string}> {
    if (!this.transport.hostBotRoom) {
      return {ok: false, error: 'bot_unavailable'};
    }
    this.detachRoom();
    this.saveSession(null);
    this.updateBrowserUrl(null);
    const now = this.nowProvider();
    const playerId = generatePlayerId();
    const seat = (role: PlayerRole, id: string, name: string): PlayerSlotState => ({
      id,
      role,
      name,
      connected: true,
      lastSeenAt: now,
      disconnectedAt: null,
      left: false,
    });
    const preset = selectBoardPreset(boardSelection);
    const room: RoomState = {
      roomCode: generateId(GAME_CONFIG.roomCodeLength, GAME_CONFIG.roomCodeAlphabet),
      createdAt: now,
      updatedAt: now,
      boardSelection,
      players: {
        host: seat('host', playerId, hostName.trim()),
        guest: seat('guest', `bot_${difficulty}`, botName),
      },
      game: createInitialGameState(preset, selectRandomStartingPlayer(this.rng), now, true),
      rematchVotes: {host: 'pending', guest: 'pending'},
      bot: {role: 'guest', difficulty},
    };
    await this.transport.hostBotRoom(room);
    await this.attachToRoom(room, 'host', playerId, hostName.trim(), false);
    return {ok: true, room};
  }

  public async joinRoom(
    rawCode: string,
    playerName: string,
    existingPlayerId?: string,
    existingRole?: PlayerRole,
  ): Promise<{readonly ok: true; readonly room: RoomState; readonly role: PlayerRole} | {readonly ok: false; readonly error: string}> {
    const roomCode = rawCode.trim().toUpperCase();
    if (roomCode.length !== GAME_CONFIG.roomCodeLength) {
      return {ok: false, error: 'invalid_room_code'};
    }

    const resolvedId = await this.resolvePlayerId();
    const existing = await this.transport.getRoom(roomCode);
    if (!existing) {
      return {ok: false, error: 'room_not_found'};
    }

    const now = this.nowProvider();

    // 1. Reconnect to an existing seat if playerId matches.
    // Both seats can share one id (two tabs of a browser), so the saved seat is tried first.
    if (existingPlayerId) {
      const roles: readonly PlayerRole[] =
        existingRole === 'guest' ? ['guest', 'host'] : ['host', 'guest'];
      for (const role of roles) {
        const slot = existing.players[role];
        if (slot?.id === existingPlayerId) {
          const updatedSlot: PlayerSlotState = {
            ...slot,
            connected: true,
            left: false,
            disconnectedAt: null,
            lastSeenAt: now,
          };
          const nextVote: RematchVote =
            existing.rematchVotes[role] === 'exit' ? 'pending' : existing.rematchVotes[role];
          const reconnectedRoom: RoomState = {
            ...existing,
            updatedAt: now,
            players: {...existing.players, [role]: updatedSlot},
            rematchVotes: {...existing.rematchVotes, [role]: nextVote},
          };
          await this.transport.updateRoom(roomCode, {
            [`players/${role}`]: updatedSlot,
            [`rematchVotes/${role}`]: nextVote,
            updatedAt: now,
          });
          await this.attachToRoom(reconnectedRoom, role, existingPlayerId, updatedSlot.name);
          return {ok: true, room: reconnectedRoom, role};
        }
      }
    }

    // 2. Claim an open or vacated seat (guest first, then host if host explicitly left).
    const guestOpen = existing.players.guest === null || existing.players.guest.left === true;
    const hostOpen = existing.players.host === null || existing.players.host.left === true;

    let assignedRole: PlayerRole | null = null;
    if (guestOpen) {
      assignedRole = 'guest';
    } else if (hostOpen) {
      assignedRole = 'host';
    }

    if (!assignedRole) {
      return {ok: false, error: 'room_full'};
    }

    const playerId = resolvedId;
    const cleanedName =
      playerName.trim() || existing.players[assignedRole]?.name || '';
    const claimedSlot: PlayerSlotState = {
      id: playerId,
      role: assignedRole,
      name: cleanedName,
      connected: true,
      left: false,
      lastSeenAt: now,
      disconnectedAt: null,
    };

    const nextGame =
      existing.game.phase === 'waiting' ? startMatch(existing.game, now) : existing.game;

    const updatedRoom: RoomState = {
      ...existing,
      updatedAt: now,
      players: {
        ...existing.players,
        [assignedRole]: claimedSlot,
      },
      rematchVotes: {
        ...existing.rematchVotes,
        [assignedRole]: 'pending',
      },
      game: nextGame,
    };

    await this.transport.setRoom(roomCode, updatedRoom);
    await this.attachToRoom(updatedRoom, assignedRole, playerId, claimedSlot.name);
    return {ok: true, room: updatedRoom, role: assignedRole};
  }

  public async tryResumeSavedSession(): Promise<boolean> {
    const saved = this.getSavedSession();
    if (!saved) {
      return false;
    }
    const result = await this.joinRoom(saved.roomCode, saved.name, saved.playerId, saved.role);
    if (!result.ok) {
      this.saveSession(null);
      return false;
    }
    return true;
  }

  /** Saves the current room for reconnects and shows it in the address bar. */
  public rememberSession(): void {
    const ctx = this.getContext();
    if (!ctx) {
      return;
    }
    const {roomCode, players} = ctx.room;
    this.saveSession({
      roomCode,
      playerId: ctx.playerId,
      role: ctx.role,
      name: players[ctx.role]?.name ?? '',
    });
    this.updateBrowserUrl(roomCode);
  }

  private async attachToRoom(
    initialRoom: RoomState,
    role: PlayerRole,
    playerId: string,
    name: string,
    rememberSession = true,
  ): Promise<void> {
    this.detachRoom();
    this.activeRoom = initialRoom;
    this.activeRole = role;
    this.activePlayerId = playerId;

    if (rememberSession) {
      this.saveSession({
        roomCode: initialRoom.roomCode,
        playerId,
        role,
        name,
      });
      this.updateBrowserUrl(initialRoom.roomCode);
    } else {
      // An earlier room's session must not be resumed in place of this one.
      this.saveSession(null);
      this.updateBrowserUrl(null);
    }

    this.unsubscribeRoom = this.transport.subscribeRoom(initialRoom.roomCode, (snapshot) => {
      if (!snapshot) {
        this.detachRoom();
        this.saveSession(null);
        this.updateBrowserUrl(null);
        this.emit();
        return;
      }
      this.activeRoom = snapshot;
      this.emit();
    });

    this.cleanupPresence = await this.transport.registerPresence(
      initialRoom.roomCode,
      role,
      playerId,
    );

    this.emit();
  }

  public detachRoom(): void {
    this.unsubscribeRoom?.();
    this.unsubscribeRoom = null;
    this.cleanupPresence?.();
    this.cleanupPresence = null;
    this.activeRoom = null;
    this.activeRole = null;
    this.activePlayerId = null;
  }

  public async leaveRoom(): Promise<void> {
    const ctx = this.getContext();
    if (ctx) {
      const {room, role} = ctx;
      const now = this.nowProvider();
      if (room.game.phase === 'waiting' && role === 'host') {
        await this.transport.deleteRoom(room.roomCode);
      } else {
        // A matched stranger cannot come back by code, so leaving a running game forfeits it.
        const forfeit = room.matchmaking ? concedeGame(room.game, role, now) : null;
        await this.transport.updateRoom(room.roomCode, {
          ...(forfeit?.ok ? {game: forfeit.state} : {}),
          [`rematchVotes/${role}`]: 'exit',
          [`players/${role}/connected`]: false,
          [`players/${role}/left`]: true,
          [`players/${role}/disconnectedAt`]: now,
          updatedAt: now,
        });
      }
    }
    this.detachRoom();
    this.saveSession(null);
    this.updateBrowserUrl(null);
    this.emit();
  }

  public async placeTurn(
    placements: readonly PiecePlacement[],
  ): Promise<{readonly ok: true} | {readonly ok: false; readonly error: string}> {
    const ctx = this.getContext();
    if (!ctx) {
      return {ok: false, error: 'no_active_room'};
    }
    const now = this.nowProvider();
    const result = placeTurnPieces(ctx.room.game, ctx.role, placements, now);
    if (!result.ok) {
      return result;
    }
    await this.transport.updateRoom(ctx.room.roomCode, {
      game: result.state,
      updatedAt: now,
    });
    return {ok: true};
  }

  public async triggerCallImpossible(): Promise<
    {readonly ok: true} | {readonly ok: false; readonly error: string}
  > {
    const ctx = this.getContext();
    if (!ctx) {
      return {ok: false, error: 'no_active_room'};
    }
    const now = this.nowProvider();
    const result = callImpossible(ctx.room.game, ctx.role, now);
    if (!result.ok) {
      return result;
    }
    await this.transport.updateRoom(ctx.room.roomCode, {
      game: result.state,
      updatedAt: now,
    });
    return {ok: true};
  }

  public async syncProofPaths(proofPaths: ProofPaths): Promise<void> {
    const ctx = this.getContext();
    if (!ctx) {
      return;
    }
    const result = updateProofPaths(ctx.room.game, ctx.role, proofPaths);
    if (!result.ok) {
      return;
    }
    await this.transport.updateRoom(ctx.room.roomCode, {
      'game/proofPaths': result.state.proofPaths,
      updatedAt: this.nowProvider(),
    });
  }

  public async submitProofSolution(
    proofPaths: ProofPaths,
  ): Promise<
    | {readonly ok: true; readonly validation: ProofValidationResult}
    | {readonly ok: false; readonly error: string; readonly validation?: ProofValidationResult}
  > {
    const ctx = this.getContext();
    if (!ctx) {
      return {ok: false, error: 'no_active_room'};
    }
    const now = this.nowProvider();
    const result = submitProof(ctx.room.game, ctx.role, proofPaths, now);
    if (!result.ok) {
      return result;
    }
    await this.transport.updateRoom(ctx.room.roomCode, {
      game: result.state,
      rematchVotes: {host: 'pending', guest: 'pending'},
      updatedAt: now,
    });
    return {ok: true, validation: result.validation};
  }

  public async forfeitCurrentProof(): Promise<void> {
    const ctx = this.getContext();
    if (!ctx) {
      return;
    }
    const now = this.nowProvider();
    const result = forfeitProof(ctx.room.game, ctx.role, now);
    if (!result.ok) {
      return;
    }
    await this.transport.updateRoom(ctx.room.roomCode, {
      game: result.state,
      rematchVotes: {host: 'pending', guest: 'pending'},
      updatedAt: now,
    });
  }

  public async concedeMatch(): Promise<void> {
    const ctx = this.getContext();
    if (!ctx) {
      return;
    }
    const now = this.nowProvider();
    const result = concedeGame(ctx.room.game, ctx.role, now);
    if (!result.ok) {
      return;
    }
    await this.transport.updateRoom(ctx.room.roomCode, {
      game: result.state,
      rematchVotes: {host: 'pending', guest: 'pending'},
      updatedAt: now,
    });
  }

  public async checkAndApplyPhaseTimeout(): Promise<boolean> {
    const ctx = this.getContext();
    if (!ctx) {
      return false;
    }
    const now = this.nowProvider();
    const evaluated = evaluatePhaseTimeout(ctx.room.game, now);
    if (!evaluated.timedOut) {
      return false;
    }
    await this.transport.updateRoom(ctx.room.roomCode, {
      game: evaluated.state,
      rematchVotes: {host: 'pending', guest: 'pending'},
      updatedAt: now,
    });
    return true;
  }

  public async applyOpponentDisconnectTimeout(disconnectedRole: PlayerRole): Promise<void> {
    const ctx = this.getContext();
    if (!ctx) {
      return;
    }
    const now = this.nowProvider();
    const nextGame = applyDisconnectTimeout(ctx.room.game, disconnectedRole, now);
    if (nextGame === ctx.room.game) {
      return;
    }
    await this.transport.updateRoom(ctx.room.roomCode, {
      game: nextGame,
      rematchVotes: {host: 'pending', guest: 'pending'},
      updatedAt: now,
    });
  }

  public async setRematchBoardSelection(boardSelection: string): Promise<void> {
    const ctx = this.getContext();
    if (!ctx || ctx.room.game.phase !== 'finished') {
      return;
    }
    await this.transport.updateRoom(ctx.room.roomCode, {
      boardSelection,
      updatedAt: this.nowProvider(),
    });
  }

  public async submitRematchVote(
    vote: Exclude<RematchVote, 'pending'>,
    boardSelection?: string,
  ): Promise<void> {
    const ctx = this.getContext();
    if (!ctx) {
      return;
    }
    const now = this.nowProvider();
    const nextBoardSelection = boardSelection ?? ctx.room.boardSelection;
    const evaluated = applyRematchVote(ctx.room.rematchVotes, ctx.role, vote);

    if (vote === 'exit') {
      await this.leaveRoom();
      return;
    }

    if (evaluated.shouldRestart) {
      const preset = selectBoardPreset(nextBoardSelection);
      const nextGame = createRematchGameState(ctx.room.game, preset, now);
      await this.transport.updateRoom(ctx.room.roomCode, {
        boardSelection: nextBoardSelection,
        game: nextGame,
        rematchVotes: {host: 'pending', guest: 'pending'},
        updatedAt: now,
      });
      return;
    }

    await this.transport.updateRoom(ctx.room.roomCode, {
      boardSelection: nextBoardSelection,
      [`rematchVotes/${ctx.role}`]: vote,
      updatedAt: now,
    });
  }
}
