import {getApp, getApps, initializeApp, type FirebaseApp} from 'firebase/app';
import {initializeAppCheck, ReCaptchaV3Provider} from 'firebase/app-check';
import {getAuth, signInAnonymously} from 'firebase/auth';
import {
  get,
  getDatabase,
  onDisconnect,
  onValue,
  ref,
  remove,
  set,
  update,
  type Database,
} from 'firebase/database';
import {GAME_CONFIG} from '../config/game.config';
import {isFirebaseConfigured, NETWORK_CONFIG} from '../config/network.config';
import type {BoardPiece, Coord, GameState, PlayerRole, ProofPaths, RoomState} from '../core/types';
import type {
  RoomSnapshotListener,
  TransportAdapter,
  TransportMode,
} from './transport.interface';

/**
 * Firebase Realtime Database omits empty arrays and empty objects on serialization.
 * Normalize snapshots back into complete RoomState structures before returning.
 */
export function normalizeRoomState(raw: unknown): RoomState | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const data = raw as Partial<RoomState> & {game?: Partial<GameState>};
  if (!data.roomCode || !data.game) {
    return null;
  }

  const rawWalls = data.game.walls;
  const walls: Coord[] = Array.isArray(rawWalls)
    ? rawWalls
    : rawWalls && typeof rawWalls === 'object'
      ? Object.values(rawWalls)
      : [];

  const rawPieces = data.game.pieces;
  const pieces: BoardPiece[] = Array.isArray(rawPieces)
    ? rawPieces
    : rawPieces && typeof rawPieces === 'object'
      ? Object.values(rawPieces)
      : [];

  const rawPaths = data.game.proofPaths ?? {};
  const proofPaths: ProofPaths = {};
  if (rawPaths && typeof rawPaths === 'object') {
    for (const [colorId, value] of Object.entries(rawPaths)) {
      if (Array.isArray(value)) {
        proofPaths[colorId] = value;
      } else if (value && typeof value === 'object') {
        proofPaths[colorId] = Object.values(value);
      }
    }
  }

  return {
    roomCode: data.roomCode,
    createdAt: data.createdAt ?? Date.now(),
    updatedAt: data.updatedAt ?? Date.now(),
    boardSelection: data.boardSelection ?? 'standard',
    players: {
      host: data.players?.host ?? null,
      guest: data.players?.guest ?? null,
    },
    rematchVotes: {
      host: data.rematchVotes?.host ?? 'pending',
      guest: data.rematchVotes?.guest ?? 'pending',
    },
    game: {
      boardId: data.game.boardId ?? 'standard',
      gridSize: data.game.gridSize ?? GAME_CONFIG.gridSize,
      walls,
      pieces,
      phase: data.game.phase ?? 'waiting',
      startingPlayer: data.game.startingPlayer ?? 'host',
      currentTurn: data.game.currentTurn ?? 'host',
      lastPlacer: data.game.lastPlacer ?? null,
      challenger: data.game.challenger ?? null,
      defender: data.game.defender ?? null,
      proofPaths,
      phaseStartedAt: data.game.phaseStartedAt ?? Date.now(),
      phaseDurationSeconds: data.game.phaseDurationSeconds ?? GAME_CONFIG.turnDurationSeconds,
      winner: data.game.winner ?? null,
      winReason: data.game.winReason ?? null,
      turnCount: data.game.turnCount ?? 0,
    },
  };
}

/** Creates the Firebase app, attaching App Check before any service is used. */
function createFirebaseApp(): FirebaseApp {
  const app = initializeApp(NETWORK_CONFIG.firebase);
  const {siteKey, debugToken} = NETWORK_CONFIG.appCheck;
  if (siteKey) {
    if (debugToken) {
      (globalThis as {FIREBASE_APPCHECK_DEBUG_TOKEN?: string}).FIREBASE_APPCHECK_DEBUG_TOKEN =
        debugToken;
    }
    initializeAppCheck(app, {
      provider: new ReCaptchaV3Provider(siteKey),
      isTokenAutoRefreshEnabled: true,
    });
  }
  return app;
}

class RealtimeDatabaseTransport implements TransportAdapter {
  public readonly mode: TransportMode = 'firebase';
  private readonly app: FirebaseApp;
  private readonly db: Database;
  private signIn: Promise<string | null> | null = null;

  constructor() {
    this.app = getApps().length > 0 ? getApp() : createFirebaseApp();
    this.db = getDatabase(this.app);
  }

  /** Signs in anonymously on first need. A failed attempt is retried on the next call. */
  public resolvePlayerId(): Promise<string | null> {
    this.signIn ??= this.signInWithTimeout().catch((error: unknown) => {
      console.warn('Anonymous sign-in unavailable, using a local player id.', error);
      this.signIn = null;
      return null;
    });
    return this.signIn;
  }

  private async signInWithTimeout(): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('Anonymous sign-in timed out.')),
        NETWORK_CONFIG.authTimeoutMs,
      );
    });
    try {
      const credential = await Promise.race([signInAnonymously(getAuth(this.app)), timeout]);
      return credential.user.uid;
    } finally {
      clearTimeout(timer);
    }
  }

  private roomPath(roomCode: string): string {
    return `${NETWORK_CONFIG.roomPathPrefix}/${roomCode.toUpperCase()}`;
  }

  public async getRoom(roomCode: string): Promise<RoomState | null> {
    const snapshot = await get(ref(this.db, this.roomPath(roomCode)));
    return snapshot.exists() ? normalizeRoomState(snapshot.val()) : null;
  }

  public async setRoom(roomCode: string, state: RoomState): Promise<void> {
    await set(ref(this.db, this.roomPath(roomCode)), state);
  }

  public async updateRoom(roomCode: string, patch: Record<string, unknown>): Promise<void> {
    await update(ref(this.db, this.roomPath(roomCode)), patch);
  }

  public async deleteRoom(roomCode: string): Promise<void> {
    await remove(ref(this.db, this.roomPath(roomCode)));
  }

  public subscribeRoom(roomCode: string, listener: RoomSnapshotListener): () => void {
    const roomRef = ref(this.db, this.roomPath(roomCode));
    return onValue(roomRef, (snapshot) => {
      listener(snapshot.exists() ? normalizeRoomState(snapshot.val()) : null);
    });
  }

  public async registerPresence(
    roomCode: string,
    role: PlayerRole,
    _playerId: string,
  ): Promise<() => void> {
    const playerPath = `${this.roomPath(roomCode)}/players/${role}`;
    const playerRef = ref(this.db, playerPath);
    const connectedRef = ref(this.db, '.info/connected');

    const unsubscribe = onValue(connectedRef, (snap) => {
      if (snap.val() !== true) {
        return;
      }
      void onDisconnect(playerRef)
        .update({
          connected: false,
          disconnectedAt: Date.now(),
        })
        .then(() =>
          update(playerRef, {
            connected: true,
            disconnectedAt: null,
            lastSeenAt: Date.now(),
          }),
        );
    });

    return () => {
      unsubscribe();
      void onDisconnect(playerRef).cancel();
    };
  }
}

/**
 * Local fallback transport used only when Firebase RTDB credentials are not yet configured.
 * Uses the Vite dev/preview SSE relay for cross-context sync and onDisconnect simulation,
 * falling back to BroadcastChannel + localStorage on static builds without a relay server.
 */
class LocalRelayTransport implements TransportAdapter {
  public readonly mode: TransportMode = 'local-relay';
  private readonly endpoint = NETWORK_CONFIG.localRelayEndpoint;
  private relayAvailable: boolean | null = null;
  private readonly channel: BroadcastChannel | null =
    typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('color-link-local-sync') : null;
  private readonly localListeners = new Map<string, Set<RoomSnapshotListener>>();

  constructor() {
    if (this.channel) {
      this.channel.onmessage = (event: MessageEvent<{roomCode: string; state: RoomState | null}>) => {
        const listeners = this.localListeners.get(event.data.roomCode);
        if (!listeners) {
          return;
        }
        for (const listener of listeners) {
          listener(normalizeRoomState(event.data.state));
        }
      };
    }
  }

  private roomKey(roomCode: string): string {
    return `${NETWORK_CONFIG.roomPathPrefix}/${roomCode.toUpperCase()}`;
  }

  private storageKey(roomCode: string): string {
    return `color-link-room:${roomCode.toUpperCase()}`;
  }

  private async checkRelay(): Promise<boolean> {
    if (this.relayAvailable !== null) {
      return this.relayAvailable;
    }
    try {
      const response = await fetch(`${this.endpoint}?key=__ping`, {method: 'GET'});
      const contentType = response.headers.get('content-type') ?? '';
      this.relayAvailable = response.ok && contentType.includes('application/json');
    } catch {
      this.relayAvailable = false;
    }
    return this.relayAvailable;
  }

  private readFromLocalStorage(roomCode: string): RoomState | null {
    try {
      const raw = window.localStorage.getItem(this.storageKey(roomCode));
      return raw ? normalizeRoomState(JSON.parse(raw)) : null;
    } catch {
      return null;
    }
  }

  private writeToLocalStorage(roomCode: string, state: RoomState | null): void {
    try {
      if (state === null) {
        window.localStorage.removeItem(this.storageKey(roomCode));
      } else {
        window.localStorage.setItem(this.storageKey(roomCode), JSON.stringify(state));
      }
      this.channel?.postMessage({roomCode: roomCode.toUpperCase(), state});
      const listeners = this.localListeners.get(roomCode.toUpperCase());
      if (listeners) {
        for (const listener of listeners) {
          listener(state);
        }
      }
    } catch {
      // Ignore storage quota issues.
    }
  }

  public async getRoom(roomCode: string): Promise<RoomState | null> {
    const code = roomCode.toUpperCase();
    if (await this.checkRelay()) {
      const response = await fetch(
        `${this.endpoint}?key=${encodeURIComponent(this.roomKey(code))}`,
      );
      const data = (await response.json()) as {value: unknown};
      return normalizeRoomState(data.value);
    }
    return this.readFromLocalStorage(code);
  }

  public async setRoom(roomCode: string, state: RoomState): Promise<void> {
    const code = roomCode.toUpperCase();
    if (await this.checkRelay()) {
      await fetch(`${this.endpoint}?key=${encodeURIComponent(this.roomKey(code))}`, {
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({value: state}),
      });
      return;
    }
    this.writeToLocalStorage(code, state);
  }

  public async updateRoom(roomCode: string, patch: Record<string, unknown>): Promise<void> {
    const code = roomCode.toUpperCase();
    if (await this.checkRelay()) {
      await fetch(`${this.endpoint}?key=${encodeURIComponent(this.roomKey(code))}`, {
        method: 'PATCH',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({patch}),
      });
      return;
    }
    const existing = this.readFromLocalStorage(code);
    if (!existing) {
      return;
    }
    const clone = JSON.parse(JSON.stringify(existing)) as Record<string, unknown>;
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
        cursor[last] = val;
      }
    }
    this.writeToLocalStorage(code, normalizeRoomState(clone));
  }

  public async deleteRoom(roomCode: string): Promise<void> {
    const code = roomCode.toUpperCase();
    if (await this.checkRelay()) {
      await fetch(`${this.endpoint}?key=${encodeURIComponent(this.roomKey(code))}`, {
        method: 'DELETE',
      });
      return;
    }
    this.writeToLocalStorage(code, null);
  }

  public subscribeRoom(roomCode: string, listener: RoomSnapshotListener): () => void {
    const code = roomCode.toUpperCase();
    let closed = false;
    let source: EventSource | null = null;

    if (!this.localListeners.has(code)) {
      this.localListeners.set(code, new Set());
    }
    this.localListeners.get(code)!.add(listener);

    void this.checkRelay().then((useRelay) => {
      if (closed) {
        return;
      }
      if (useRelay && typeof EventSource !== 'undefined') {
        const streamUrl = `${this.endpoint}/stream?key=${encodeURIComponent(this.roomKey(code))}`;
        source = new EventSource(streamUrl);
        source.onmessage = (event: MessageEvent<string>) => {
          try {
            const parsed = JSON.parse(event.data) as {value: unknown};
            listener(normalizeRoomState(parsed.value));
          } catch {
            // Ignore malformed frame.
          }
        };
      } else {
        listener(this.readFromLocalStorage(code));
      }
    });

    return () => {
      closed = true;
      source?.close();
      this.localListeners.get(code)?.delete(listener);
    };
  }

  public async registerPresence(
    roomCode: string,
    role: PlayerRole,
    _playerId: string,
  ): Promise<() => void> {
    const code = roomCode.toUpperCase();
    const useRelay = await this.checkRelay();

    await this.updateRoom(code, {
      [`players/${role}/connected`]: true,
      [`players/${role}/disconnectedAt`]: null,
      [`players/${role}/lastSeenAt`]: Date.now(),
      updatedAt: Date.now(),
    });

    let presenceStream: EventSource | null = null;
    if (useRelay && typeof EventSource !== 'undefined') {
      const disconnectPatch = JSON.stringify({
        [`players/${role}/connected`]: false,
        [`players/${role}/disconnectedAt`]: Date.now(),
      });
      const url =
        `${this.endpoint}/stream?key=${encodeURIComponent(this.roomKey(code))}` +
        `&disconnectPath=${encodeURIComponent(this.roomKey(code))}` +
        `&disconnectPatch=${encodeURIComponent(disconnectPatch)}`;
      presenceStream = new EventSource(url);
    }

    const handleBeforeUnload = (): void => {
      presenceStream?.close();
    };
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      presenceStream?.close();
    };
  }
}

export function createTransport(): TransportAdapter {
  if (isFirebaseConfigured()) {
    return new RealtimeDatabaseTransport();
  }
  return new LocalRelayTransport();
}
