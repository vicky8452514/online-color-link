import {getApp, getApps, initializeApp, type FirebaseApp} from 'firebase/app';
import {initializeAppCheck, ReCaptchaV3Provider} from 'firebase/app-check';
import {getAuth, signInAnonymously, type Auth} from 'firebase/auth';
import {
  get,
  getDatabase,
  onDisconnect,
  onValue,
  ref,
  remove,
  runTransaction,
  serverTimestamp,
  set,
  update,
  type Database,
} from 'firebase/database';
import {GAME_CONFIG} from '../config/game.config';
import {isFirebaseConfigured, NETWORK_CONFIG} from '../config/network.config';
import type {BoardPiece, Coord, GameState, PlayerRole, ProofPaths, RoomState} from '../core/types';
import {
  claimTransition,
  countPresence,
  isClaimable,
  publishTransition,
  refreshTransition,
  removeTransition,
  type MatchmakingTransport,
  type PresenceCounts,
  type PresenceState,
  type QueueTicket,
  type RoomSnapshotListener,
  type TransportAdapter,
  type TransportMode,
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
    ...(data.matchmaking ? {matchmaking: true} : {}),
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

/**
 * The signed-in user's id, signing in anonymously only when nobody is. `signInAnonymously`
 * on its own would replace a user who logged in with an account.
 */
export async function resolveUid(auth: Auth, signIn = signInAnonymously): Promise<string> {
  await auth.authStateReady();
  return (auth.currentUser ?? (await signIn(auth)).user).uid;
}

export class RealtimeQueue implements MatchmakingTransport {
  private offset: Promise<() => number> | null = null;
  private lastWriteAt = 0;
  private stopPresence: (() => void) | null = null;
  private presenceVersion = 0;

  constructor(private readonly db: Database) {}

  private ticketRef(bucket: string) {
    return ref(this.db, `${NETWORK_CONFIG.queuePathPrefix}/${bucket}`);
  }

  /** Server time, so that a wrong local clock cannot make a stale ticket look fresh. */
  private async serverNow(): Promise<number> {
    this.offset ??= new Promise((resolve) => {
      let value = 0;
      onValue(ref(this.db, '.info/serverTimeOffset'), (snapshot) => {
        value = Number(snapshot.val()) || 0;
        resolve(() => value);
      });
    });
    return Date.now() + (await this.offset)();
  }

  /** The rules reject queue writes that follow each other too closely. */
  private async reserveWrite(uid: string): Promise<void> {
    const wait = this.lastWriteAt + NETWORK_CONFIG.queueWriteGapMs - Date.now();
    this.lastWriteAt = Date.now() + Math.max(wait, 0);
    if (wait > 0) {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    const limitRef = ref(this.db, `${NETWORK_CONFIG.limitPathPrefix}/${uid}`);
    try {
      await set(limitRef, serverTimestamp());
    } catch {
      // Another tab, or this page before a reload, may have written moments ago.
      await new Promise((resolve) => setTimeout(resolve, NETWORK_CONFIG.queueWriteGapMs));
      await set(limitRef, serverTimestamp());
    }
  }

  public async claimTicket(bucket: string, claimerId: string): Promise<QueueTicket | null> {
    const ticketRef = this.ticketRef(bucket);
    const waiting = (await get(ticketRef)).val() as QueueTicket | null;
    if (!isClaimable(waiting, await this.serverNow())) {
      return null;
    }
    await this.reserveWrite(claimerId);
    const now = await this.serverNow();
    const result = await runTransaction(
      ticketRef,
      (current: QueueTicket | null) => claimTransition(current, claimerId, now),
      {applyLocally: false},
    );
    return result.committed ? (result.snapshot.val() as QueueTicket | null) : null;
  }

  public async publishTicket(bucket: string, uid: string, roomCode: string): Promise<boolean> {
    const ticketRef = this.ticketRef(bucket);
    await this.reserveWrite(uid);
    const now = await this.serverNow();
    const stamp = serverTimestamp() as unknown as number;
    const result = await runTransaction(
      ticketRef,
      (current: QueueTicket | null) => publishTransition(current, uid, roomCode, now, stamp),
      {applyLocally: false},
    );
    if (result.committed) {
      await onDisconnect(ticketRef).remove();
    }
    return result.committed;
  }

  public async refreshTicket(bucket: string, roomCode: string): Promise<QueueTicket | null> {
    const ticketRef = this.ticketRef(bucket);
    const current = (await get(ticketRef)).val() as QueueTicket | null;
    if (current?.roomCode === roomCode) {
      await this.reserveWrite(current.uid);
      const stamp = serverTimestamp() as unknown as number;
      const result = await runTransaction(
        ticketRef,
        (value: QueueTicket | null) => refreshTransition(value, roomCode, stamp),
        {applyLocally: false},
      );
      const next = result.snapshot.val() as QueueTicket | null;
      if (result.committed && next) {
        return next;
      }
    }
    // The bucket is no longer ours: a disconnect must not clear someone else's ticket.
    await onDisconnect(ticketRef).cancel();
    return null;
  }

  public async removeTicket(bucket: string, roomCode: string): Promise<void> {
    const ticketRef = this.ticketRef(bucket);
    // Removed before the disconnect handler is cancelled, so closing the tab in between is safe.
    await runTransaction(
      ticketRef,
      (current: QueueTicket | null) => removeTransition(current, roomCode),
      {applyLocally: false},
    );
    await onDisconnect(ticketRef).cancel();
  }

  public async setPresence(uid: string, state: PresenceState | null): Promise<void> {
    const presenceRef = ref(this.db, `${NETWORK_CONFIG.presencePathPrefix}/${uid}`);
    this.stopPresence?.();
    this.stopPresence = null;
    const version = ++this.presenceVersion;
    if (!state) {
      // Removed first: if the tab closes before the cancel, the handler still cleans up.
      await remove(presenceRef);
      await onDisconnect(presenceRef).cancel();
      return;
    }
    // Written again after every reconnect, because a disconnect removes the entry.
    this.stopPresence = onValue(ref(this.db, '.info/connected'), (snapshot) => {
      if (snapshot.val() !== true) {
        return;
      }
      void onDisconnect(presenceRef)
        .remove()
        // A later call may have replaced or cleared the entry while this one was waiting.
        .then(() =>
          version === this.presenceVersion
            ? set(presenceRef, {state, updatedAt: serverTimestamp()})
            : undefined,
        )
        .catch((error: unknown) => console.warn('Presence update failed.', error));
    });
  }

  public subscribePresenceCounts(listener: (counts: PresenceCounts) => void): () => void {
    return onValue(
      ref(this.db, NETWORK_CONFIG.presencePathPrefix),
      (snapshot) => {
        listener(countPresence(snapshot.val()));
      },
      (error) => console.warn('Online counts unavailable.', error),
    );
  }
}

export class RealtimeDatabaseTransport implements TransportAdapter {
  public readonly mode: TransportMode = 'firebase';
  private readonly app: FirebaseApp;
  private readonly db: Database;
  public readonly matchmaking: MatchmakingTransport;
  private signIn: Promise<string | null> | null = null;
  /** Rooms to delete, rather than mark as disconnected, when this client drops. */
  private readonly ephemeralRooms = new Set<string>();
  private readonly presenceArmers = new Map<string, () => Promise<void>>();

  /** Pass a database only from tests that run against the emulator. */
  constructor(database?: Database) {
    this.app = database?.app ?? (getApps().length > 0 ? getApp() : createFirebaseApp());
    this.db = database ?? getDatabase(this.app);
    this.matchmaking = new RealtimeQueue(this.db);
  }

  /** Asked every time, because the user can change. Concurrent calls share one attempt. */
  public resolvePlayerId(): Promise<string | null> {
    this.signIn ??= this.signInWithTimeout()
      .catch((error: unknown) => {
        console.warn('Anonymous sign-in unavailable, using a local player id.', error);
        return null;
      })
      .finally(() => {
        this.signIn = null;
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
      return await Promise.race([resolveUid(getAuth(this.app)), timeout]);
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
    const code = roomCode.toUpperCase();
    const roomRef = ref(this.db, this.roomPath(code));
    const playerRef = ref(this.db, `${this.roomPath(code)}/players/${role}`);
    const connectedRef = ref(this.db, '.info/connected');

    const arm = async (): Promise<void> => {
      if (this.ephemeralRooms.has(code)) {
        // Writing presence into an already removed room would leave a partial record.
        if (!(await get(roomRef)).exists()) {
          return;
        }
        await onDisconnect(roomRef).remove();
      } else {
        await onDisconnect(playerRef).update({
          connected: false,
          disconnectedAt: Date.now(),
        });
      }
      await update(playerRef, {
        connected: true,
        disconnectedAt: null,
        lastSeenAt: Date.now(),
      });
    };
    this.presenceArmers.set(code, arm);

    const unsubscribe = onValue(connectedRef, (snap) => {
      if (snap.val() === true) {
        void arm().catch((error: unknown) => console.warn('Presence update failed.', error));
      }
    });

    return () => {
      unsubscribe();
      this.presenceArmers.delete(code);
      if (this.ephemeralRooms.delete(code)) {
        void onDisconnect(roomRef).cancel();
      }
      void onDisconnect(playerRef).cancel();
    };
  }

  public async removeRoomOnDisconnect(roomCode: string, enabled: boolean): Promise<void> {
    const code = roomCode.toUpperCase();
    if (enabled) {
      this.ephemeralRooms.add(code);
    } else {
      this.ephemeralRooms.delete(code);
    }
    // Cancelling at the room also drops the player's own handler underneath it.
    await onDisconnect(ref(this.db, this.roomPath(code))).cancel();
    await this.presenceArmers.get(code)?.();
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
  private readonly pageHideRemovals = new Map<string, () => void>();
  public readonly matchmaking: MatchmakingTransport = new LocalRelayQueue(() => this.checkRelay());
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

  public async removeRoomOnDisconnect(roomCode: string, enabled: boolean): Promise<void> {
    const code = roomCode.toUpperCase();
    this.pageHideRemovals.get(code)?.();
    this.pageHideRemovals.delete(code);
    if (!enabled) {
      return;
    }
    const useRelay = await this.checkRelay();
    this.pageHideRemovals.set(
      code,
      onPageHide(() => {
        if (useRelay) {
          void fetch(`${this.endpoint}?key=${encodeURIComponent(this.roomKey(code))}`, {
            method: 'DELETE',
            keepalive: true,
          });
        } else {
          this.writeToLocalStorage(code, null);
        }
      }),
    );
  }

  public async deleteRoom(roomCode: string): Promise<void> {
    const code = roomCode.toUpperCase();
    await this.removeRoomOnDisconnect(code, false);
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

type KeyUpdate<T> = (current: T | null) => T | null | undefined;

/** Stand-in for `onDisconnect` on the local relay; returns a function that cancels it. */
function onPageHide(handler: () => void): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }
  window.addEventListener('pagehide', handler);
  return () => window.removeEventListener('pagehide', handler);
}

/** Best-effort queue for local development and tests; atomic only through the dev relay. */
class LocalRelayQueue implements MatchmakingTransport {
  private readonly endpoint = NETWORK_CONFIG.localRelayEndpoint;
  private dropPresence: (() => void) | null = null;

  constructor(private readonly useRelay: () => Promise<boolean>) {}

  private url(key: string): string {
    return `${this.endpoint}?key=${encodeURIComponent(key)}`;
  }

  private async read<T>(key: string): Promise<T | null> {
    if (await this.useRelay()) {
      const data = (await (await fetch(this.url(key))).json()) as {value: T | null};
      return data.value;
    }
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  }

  /** Compare-and-swap, retried until no other writer got in between. */
  private async transact<T>(
    key: string,
    update: KeyUpdate<T>,
  ): Promise<{readonly committed: boolean; readonly value: T | null}> {
    for (;;) {
      const current = await this.read<T>(key);
      const next = update(current);
      if (next === undefined) {
        return {committed: false, value: current};
      }
      if (await this.useRelay()) {
        const response = await fetch(this.url(key), {
          method: 'PUT',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({value: next, expected: current}),
        });
        if (!((await response.json()) as {ok: boolean}).ok) {
          continue;
        }
      } else if (next === null) {
        window.localStorage.removeItem(key);
      } else {
        window.localStorage.setItem(key, JSON.stringify(next));
      }
      return {committed: true, value: next};
    }
  }

  private ticketKey(bucket: string): string {
    return `${NETWORK_CONFIG.queuePathPrefix}/${bucket}`;
  }

  public async claimTicket(bucket: string, claimerId: string): Promise<QueueTicket | null> {
    const result = await this.transact<QueueTicket>(this.ticketKey(bucket), (current) =>
      claimTransition(current, claimerId, Date.now()),
    );
    return result.committed ? result.value : null;
  }

  public async publishTicket(bucket: string, uid: string, roomCode: string): Promise<boolean> {
    const result = await this.transact<QueueTicket>(this.ticketKey(bucket), (current) =>
      publishTransition(current, uid, roomCode, Date.now()),
    );
    return result.committed;
  }

  public async refreshTicket(bucket: string, roomCode: string): Promise<QueueTicket | null> {
    const result = await this.transact<QueueTicket>(this.ticketKey(bucket), (current) =>
      refreshTransition(current, roomCode, Date.now()),
    );
    return result.committed ? result.value : null;
  }

  public async removeTicket(bucket: string, roomCode: string): Promise<void> {
    await this.transact<QueueTicket>(this.ticketKey(bucket), (current) =>
      removeTransition(current, roomCode),
    );
  }

  public async setPresence(uid: string, state: PresenceState | null): Promise<void> {
    const key = NETWORK_CONFIG.presencePathPrefix;
    await this.transact<Record<string, unknown>>(key, (current) => ({
      ...current,
      [uid]: state ? {state, updatedAt: Date.now()} : null,
    }));
    this.dropPresence?.();
    this.dropPresence = null;
    if (state && (await this.useRelay())) {
      this.dropPresence = onPageHide(() => {
        void fetch(this.url(key), {
          method: 'PATCH',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({patch: {[uid]: null}}),
          keepalive: true,
        });
      });
    }
  }

  /** Polled: browsers cap the number of open event streams per origin across all tabs. */
  public subscribePresenceCounts(listener: (counts: PresenceCounts) => void): () => void {
    let closed = false;
    const poll = (): void => {
      void this.read(NETWORK_CONFIG.presencePathPrefix).then((value) => {
        if (!closed) {
          listener(countPresence(value));
        }
      });
    };
    poll();
    const timer = setInterval(poll, NETWORK_CONFIG.localRelayPollMs);
    return () => {
      closed = true;
      clearInterval(timer);
    };
  }
}

export function createTransport(): TransportAdapter {
  if (isFirebaseConfigured()) {
    return new RealtimeDatabaseTransport();
  }
  return new LocalRelayTransport();
}
