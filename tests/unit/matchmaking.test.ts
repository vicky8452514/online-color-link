import {describe, expect, it, vi} from 'vitest';
import {
  BOARD_CATEGORIES,
  getCategoryPresets,
  selectBoardPreset,
} from '../../src/config/boards.config';
import {NETWORK_CONFIG} from '../../src/config/network.config';
import type {PlayerRole} from '../../src/core/types';
import {
  ANY_CATEGORY_ID,
  MatchmakingService,
  resolveCategory,
  type Scheduler,
} from '../../src/network/matchmaking.service';
import {RoomService} from '../../src/network/room.service';
import {resolveUid} from '../../src/network/firebase.transport';
import {MockTransport} from './mock.transport';

const BUCKET = 'test';

function clockedTransport() {
  const clock = {now: 1_000};
  const transport = new MockTransport(() => clock.now);
  return {clock, transport, queue: transport.matchmaking};
}

describe('Matchmaking queue', () => {
  it('lets only one of two racing claimers win a ticket', async () => {
    const {queue} = clockedTransport();
    await queue.publishTicket(BUCKET, 'waiter', 'ROOM1');
    const results = await Promise.all([
      queue.claimTicket(BUCKET, 'first'),
      queue.claimTicket(BUCKET, 'second'),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(queue.tickets.get(BUCKET)?.claimedBy).toBe('first');
  });

  it('does not let a stale ticket be claimed, and allows replacing it', async () => {
    const {clock, queue} = clockedTransport();
    await queue.publishTicket(BUCKET, 'waiter', 'ROOM1');
    clock.now += NETWORK_CONFIG.ticketStaleMs;
    expect(await queue.claimTicket(BUCKET, 'late')).toBeNull();
    expect(await queue.publishTicket(BUCKET, 'next', 'ROOM2')).toBe(true);
  });

  it('protects a waiting ticket from being replaced or removed by another room', async () => {
    const {queue} = clockedTransport();
    await queue.publishTicket(BUCKET, 'waiter', 'ROOM1');
    expect(await queue.publishTicket(BUCKET, 'other', 'ROOM2')).toBe(false);
    await queue.removeTicket(BUCKET, 'ROOM2');
    expect(await queue.refreshTicket(BUCKET, 'ROOM2')).toBeNull();
    expect(queue.tickets.get(BUCKET)?.roomCode).toBe('ROOM1');
    await queue.removeTicket(BUCKET, 'ROOM1');
    expect(queue.tickets.has(BUCKET)).toBe(false);
  });
});

/** Manual clock shared by the services and the mock queue. */
class FakeClock implements Scheduler {
  private time = 1_000;
  private nextHandle = 0;
  private readonly timers = new Map<number, {at: number; run: () => void}>();

  public now(): number {
    return this.time;
  }

  public setTimeout(run: () => void, ms: number): number {
    this.nextHandle += 1;
    this.timers.set(this.nextHandle, {at: this.time + ms, run});
    return this.nextHandle;
  }

  public clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  public async advance(ms: number): Promise<void> {
    const end = this.time + ms;
    for (;;) {
      const due = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.time = due[1].at;
      due[1].run();
      await settle();
    }
    this.time = end;
  }
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function lobby() {
  const clock = new FakeClock();
  const transport = new MockTransport(() => clock.now());
  const player = () => {
    const rooms = new RoomService(transport, () => clock.now());
    return {rooms, matchmaking: new MatchmakingService(transport, rooms, clock)};
  };
  return {clock, transport, queue: transport.matchmaking, player};
}

const BUCKET_NAME = NETWORK_CONFIG.queueBucket;

/** Fills the presence list so that `total` entries are online before the searcher joins. */
async function fillLobby(queue: MockTransport['matchmaking'], total: number) {
  for (let i = 0; i < total; i += 1) {
    await queue.setPresence(`other-${i}`, i % 2 ? 'searching' : 'playing');
  }
}

describe('Board category choice', () => {
  it('maps the default to the shared bucket and each category to its own', () => {
    expect(resolveCategory(ANY_CATEGORY_ID)).toEqual({
      bucket: NETWORK_CONFIG.queueBucket,
      boardSelection: NETWORK_CONFIG.matchmakingBoardSelection,
    });
    const buckets = BOARD_CATEGORIES.map((c) => resolveCategory(c.id).bucket);
    expect(new Set(buckets).size).toBe(BOARD_CATEGORIES.length);
    for (const category of BOARD_CATEGORIES.filter((c) => c.id !== ANY_CATEGORY_ID)) {
      const preset = selectBoardPreset(resolveCategory(category.id).boardSelection, () => 0.99);
      expect(getCategoryPresets(category).map((p) => p.id)).toContain(preset.id);
    }
  });

  it('opens only at the threshold and then searches in the chosen bucket', async () => {
    const {queue, player} = lobby();
    const searcher = player();
    await searcher.matchmaking.start('Searcher');
    searcher.matchmaking.subscribeCounts(() => {});
    await fillLobby(queue, NETWORK_CONFIG.categoryChoiceThreshold - 2);
    await settle();
    expect(searcher.matchmaking.isCategoryChoiceOpen()).toBe(false);
    await searcher.matchmaking.chooseCategory('citadel');
    expect(searcher.matchmaking.getCategory()).toBe(ANY_CATEGORY_ID);

    await queue.setPresence('one-more', 'playing');
    expect(searcher.matchmaking.isCategoryChoiceOpen()).toBe(true);
    await searcher.matchmaking.chooseCategory('citadel');
    await settle();
    expect([...queue.tickets.keys()]).toEqual(['citadel']);
    expect(searcher.rooms.getContext()?.room.game.boardId).toMatch(/^citadel/);
    expect(queue.presence.size).toBe(NETWORK_CONFIG.categoryChoiceThreshold);

    // Falling below the threshold returns the search to the shared bucket.
    await queue.setPresence('one-more', null);
    await settle();
    expect(searcher.matchmaking.getCategory()).toBe(ANY_CATEGORY_ID);
    expect([...queue.tickets.keys()]).toEqual([NETWORK_CONFIG.queueBucket]);
  });

  it('pairs players of the same category only, and cleans up after a cancelled change', async () => {
    const {queue, player} = lobby();
    await fillLobby(queue, NETWORK_CONFIG.categoryChoiceThreshold);
    const [first, second] = [player(), player()];
    for (const each of [first, second]) {
      each.matchmaking.subscribeCounts(() => {});
    }
    await first.matchmaking.start('First');
    await settle();
    await first.matchmaking.chooseCategory('citadel');
    await second.matchmaking.start('Second');
    await settle();
    expect(second.matchmaking.getState()).toBe('searching');

    await second.matchmaking.chooseCategory('citadel');
    await settle();
    expect(first.matchmaking.getState()).toBe('matched');
    expect(second.matchmaking.getState()).toBe('matched');
    expect(queue.tickets.size).toBe(0);

    const third = player();
    third.matchmaking.subscribeCounts(() => {});
    await third.matchmaking.start('Third');
    await settle();
    const changing = third.matchmaking.chooseCategory('citadel');
    await third.matchmaking.cancel();
    await changing;
    await settle();
    expect(third.rooms.getContext()).toBeNull();
    expect(queue.tickets.size).toBe(0);
    expect(queue.presence.size).toBe(NETWORK_CONFIG.categoryChoiceThreshold + 2);
  });
});

describe('Matchmaking service', () => {
  it('pairs two searching players into one room', async () => {
    const {queue, player} = lobby();
    const first = player();
    const second = player();
    await first.matchmaking.start('First');
    expect(first.matchmaking.getState()).toBe('searching');
    expect(queue.presence.size).toBe(1);

    await second.matchmaking.start('Second');
    await settle();
    expect(first.matchmaking.getState()).toBe('matched');
    expect(second.matchmaking.getState()).toBe('matched');
    expect(second.rooms.getContext()?.room.roomCode).toBe(first.rooms.getContext()?.room.roomCode);
    expect(second.rooms.getContext()?.role).toBe('guest');
    expect(queue.tickets.size).toBe(0);
    expect([...queue.presence.values()].map((e) => e.state)).toEqual(['playing', 'playing']);

    await second.rooms.leaveRoom();
    await settle();
    expect(second.matchmaking.getState()).toBe('idle');
    expect(queue.presence.size).toBe(1);
  });

  it.each(['waiter', 'claimer'] as const)(
    'ends the match when the %s leaves, and never sends them back into it',
    async (leaver) => {
      const {queue, player} = lobby();
      const [waiter, claimer] = [player(), player()];
      await waiter.matchmaking.start('Waiter');
      await claimer.matchmaking.start('Claimer');
      await settle();
      const [goes, stays] = leaver === 'waiter' ? [waiter, claimer] : [claimer, waiter];
      const oldCode = goes.rooms.getContext()!.room.roomCode;
      const stayingRole = stays.rooms.getContext()!.role;

      await goes.rooms.leaveRoom();
      await settle();
      const game = stays.rooms.getContext()!.room.game;
      expect(game.phase).toBe('finished');
      expect(game.winner).toBe(stayingRole);
      expect(game.winReason).toBe('concede');
      expect(queue.presence.size).toBe(1);

      await goes.matchmaking.start('Again');
      await settle();
      expect(goes.matchmaking.getState()).toBe('searching');
      expect(goes.rooms.getContext()!.room.roomCode).not.toBe(oldCode);
      expect([...queue.presence.values()].map((e) => e.state).sort()).toEqual([
        'playing',
        'searching',
      ]);

      await stays.rooms.submitRematchVote('exit');
      await settle();
      await goes.matchmaking.cancel();
      expect(stays.rooms.getContext()).toBeNull();
      expect(queue.presence.size).toBe(0);
    },
  );

  it('keeps a room-code game open for a player who leaves, so they can rejoin', async () => {
    const {player} = lobby();
    const [host, guest] = [player(), player()];
    const created = await host.rooms.createRoom('Host', 'standard');
    if (!created.ok) throw new Error(created.error);
    await guest.rooms.joinRoom(created.room.roomCode, 'Guest');
    await guest.rooms.leaveRoom();
    expect(host.rooms.getContext()!.room.game.phase).toBe('placement');
    expect(host.rooms.getContext()!.room.players.guest?.left).toBe(true);
  });

  it('ignores a ticket that has gone stale and waits instead', async () => {
    const {clock, queue, player} = lobby();
    await queue.publishTicket(BUCKET_NAME, 'ghost', 'GHOST');
    await clock.advance(NETWORK_CONFIG.ticketStaleMs);
    const searcher = player();
    await searcher.matchmaking.start('Searcher');
    expect(searcher.matchmaking.getState()).toBe('searching');
    expect(queue.tickets.get(BUCKET_NAME)?.roomCode).toBe(
      searcher.rooms.getContext()?.room.roomCode,
    );
  });

  it('becomes the waiter when the claimed room has vanished', async () => {
    const {queue, player} = lobby();
    await queue.publishTicket(BUCKET_NAME, 'ghost', 'GHOST');
    const searcher = player();
    await searcher.matchmaking.start('Searcher');
    expect(searcher.matchmaking.getState()).toBe('searching');
    expect(searcher.rooms.getContext()?.role).toBe('host');
    expect(queue.tickets.get(BUCKET_NAME)?.roomCode).not.toBe('GHOST');
  });

  it('offers its ticket again when a claimer never joins', async () => {
    const {clock, queue, player} = lobby();
    const waiter = player();
    await waiter.matchmaking.start('Waiter');
    await queue.claimTicket(BUCKET_NAME, 'ghost');
    await clock.advance(NETWORK_CONFIG.claimTimeoutMs + NETWORK_CONFIG.ticketRefreshMs);
    expect(queue.tickets.get(BUCKET_NAME)?.claimedBy).toBeUndefined();
  });

  it('keeps the room for a late claimer before moving to another waiter', async () => {
    const {clock, queue, player} = lobby();
    const waiter = player();
    await waiter.matchmaking.start('Waiter');
    const code = waiter.rooms.getContext()!.room.roomCode;
    await queue.claimTicket(BUCKET_NAME, 'late');
    await queue.publishTicket(BUCKET_NAME, 'other', 'OTHER');

    await clock.advance(NETWORK_CONFIG.ticketRefreshMs);
    expect(waiter.rooms.getContext()?.room.roomCode).toBe(code);

    for (let t = 0; t < NETWORK_CONFIG.claimTimeoutMs; t += NETWORK_CONFIG.ticketRefreshMs) {
      // The other waiter keeps its ticket alive.
      await queue.refreshTicket(BUCKET_NAME, 'OTHER');
      await clock.advance(NETWORK_CONFIG.ticketRefreshMs);
    }
    expect(waiter.rooms.getContext()?.room.roomCode).not.toBe(code);
    expect(waiter.matchmaking.getState()).toBe('searching');
  });

  it('removes an unjoined room when the waiter drops, and keeps a matched one', async () => {
    const {transport, player} = lobby();
    const waiter = player();
    await waiter.matchmaking.start('Waiter');
    const dropped = waiter.rooms.getContext()!.room.roomCode;
    await transport.simulateDisconnect(dropped, 'host');
    await settle();
    expect(await transport.getRoom(dropped)).toBeNull();
    // Back online, the waiter opens a fresh room.
    const reopened = waiter.rooms.getContext()!.room.roomCode;
    expect(reopened).not.toBe(dropped);
    expect(waiter.matchmaking.getState()).toBe('searching');

    const second = player();
    await second.matchmaking.start('Second');
    await settle();
    await transport.simulateDisconnect(reopened, 'host');
    expect((await transport.getRoom(reopened))?.players.host?.connected).toBe(false);
  });

  it('cleans up ticket, presence and waiting room on cancel', async () => {
    const {transport, queue, player} = lobby();
    const waiter = player();
    await waiter.matchmaking.start('Waiter');
    const code = waiter.rooms.getContext()!.room.roomCode;
    await waiter.matchmaking.cancel();
    expect(waiter.matchmaking.getState()).toBe('idle');
    expect(queue.tickets.size).toBe(0);
    expect(queue.presence.size).toBe(0);
    expect(await transport.getRoom(code)).toBeNull();
  });

  it('leaves nothing behind when cancelled before the search has finished', async () => {
    const {queue, player} = lobby();
    const waiter = player();
    const searching = waiter.matchmaking.start('Waiter');
    await waiter.matchmaking.cancel();
    await searching;
    expect(waiter.rooms.getContext()).toBeNull();
    expect(queue.tickets.size).toBe(0);
    expect(queue.presence.size).toBe(0);
  });

  it('never touches presence before it has a player id', async () => {
    const {queue, player} = lobby();
    const setPresence = vi.spyOn(queue, 'setPresence');
    const waiter = player();
    const searching = waiter.matchmaking.start('Waiter');
    await waiter.matchmaking.cancel();
    await searching;
    expect(setPresence).not.toHaveBeenCalled();
  });

  it('asks after the waiting time and can keep waiting repeatedly', async () => {
    const {clock, queue, player} = lobby();
    const waiter = player();
    await waiter.matchmaking.start('Waiter');
    for (let i = 0; i < 2; i += 1) {
      await clock.advance(NETWORK_CONFIG.matchPromptMs - 1);
      expect(waiter.matchmaking.getState()).toBe('searching');
      await clock.advance(1);
      expect(waiter.matchmaking.getState()).toBe('prompt');
      // The ticket stays claimable while the question is open.
      expect(queue.tickets.get(BUCKET_NAME)?.updatedAt).toBeGreaterThan(
        clock.now() - NETWORK_CONFIG.ticketStaleMs,
      );
      waiter.matchmaking.keepWaiting();
    }
  });

  it('cancels the search when the player takes the computer instead', async () => {
    const {queue, player, clock} = lobby();
    const waiter = player();
    await waiter.matchmaking.start('Waiter');
    await clock.advance(NETWORK_CONFIG.matchPromptMs);
    const hostBotRoom = vi.fn(async () => {});
    Object.assign((waiter.rooms as unknown as {transport: object}).transport, {hostBotRoom});
    expect(await waiter.matchmaking.playComputer('Computer', 'easy')).toBe(true);
    expect(hostBotRoom).toHaveBeenCalledOnce();
    expect(waiter.matchmaking.getState()).toBe('idle');
    expect(queue.tickets.size).toBe(0);
    expect(queue.presence.size).toBe(0);
  });

  it('counts searching and playing players only while subscribed', async () => {
    const {queue, player} = lobby();
    const [first, second, third] = [player(), player(), player()];
    const seen: {searching: number; playing: number}[] = [];
    const unsubscribe = first.matchmaking.subscribeCounts((counts) => seen.push(counts));
    await settle();

    await first.matchmaking.start('First');
    expect(seen.at(-1)).toEqual({searching: 1, playing: 0});
    await second.matchmaking.start('Second');
    await settle();
    await third.matchmaking.start('Third');
    expect(seen.at(-1)).toEqual({searching: 1, playing: 2});

    unsubscribe();
    const reported = seen.length;
    await third.matchmaking.cancel();
    expect(seen).toHaveLength(reported);
    expect(queue.presence.size).toBe(2);
  });

  it('never subscribes when the panel closes before sign-in finishes', async () => {
    const {queue, player} = lobby();
    const subscribe = vi.spyOn(queue, 'subscribePresenceCounts');
    player().matchmaking.subscribeCounts(() => {})();
    await settle();
    expect(subscribe).not.toHaveBeenCalled();
  });

  it('reports failure when the transport cannot match players', async () => {
    const transport = new MockTransport();
    Object.defineProperty(transport, 'matchmaking', {value: undefined});
    const service = new MatchmakingService(transport, new RoomService(transport));
    await service.start('Nobody');
    expect(service.getState()).toBe('failed');
    await service.cancel();
  });
});

class IdentityTransport extends MockTransport {
  constructor(private readonly playerId: string | null) {
    super();
  }

  public async resolvePlayerId(): Promise<string | null> {
    return this.playerId;
  }
}

async function createAndJoin(transport: MockTransport) {
  const host = new RoomService(transport);
  const guest = new RoomService(transport);
  const created = await host.createRoom('Host', 'standard');
  if (!created.ok) throw new Error(created.error);
  const joined = await guest.joinRoom(created.room.roomCode, 'Guest');
  if (!joined.ok) throw new Error(joined.error);
  return {code: created.room.roomCode, players: joined.room.players, host, guest};
}

describe('Player identity', () => {
  it('uses the backend identity as the player id', async () => {
    const {players, host, guest} = await createAndJoin(new IdentityTransport('uid-1'));
    expect(players.host?.id).toBe('uid-1');
    expect(players.guest?.id).toBe('uid-1');
    expect(host.getContext()?.playerId).toBe('uid-1');
    expect(guest.getContext()?.playerId).toBe('uid-1');
  });

  it.each([
    ['resolves to null', () => new IdentityTransport(null)],
    ['is absent', () => new MockTransport()],
  ])('falls back to distinct local ids when the backend identity %s', async (_label, create) => {
    const {players} = await createAndJoin(create());
    expect(players.host?.id).toMatch(/^p_/);
    expect(players.guest?.id).toMatch(/^p_/);
    expect(players.host?.id).not.toBe(players.guest?.id);
  });

  it.each<PlayerRole>(['host', 'guest'])(
    'reconnects the saved %s seat when both seats share one id',
    async (role) => {
      const transport = new IdentityTransport('uid-1');
      const {code} = await createAndJoin(transport);
      const reloaded = new RoomService(transport);
      const result = await reloaded.joinRoom(code, '', 'uid-1', role);
      expect(result.ok && result.role).toBe(role);
    },
  );
});

describe('Signed-in identity', () => {
  const authWith = (uid: string | null) =>
    ({authStateReady: async () => {}, currentUser: uid ? {uid} : null}) as never;
  const anonymous = () => vi.fn(async () => ({user: {uid: 'anonymous'}}) as never);

  it('keeps a user who is already signed in', async () => {
    const signIn = anonymous();
    expect(await resolveUid(authWith('account-1'), signIn)).toBe('account-1');
    expect(signIn).not.toHaveBeenCalled();
  });

  it('signs in anonymously when nobody is signed in', async () => {
    const signIn = anonymous();
    expect(await resolveUid(authWith(null), signIn)).toBe('anonymous');
    expect(signIn).toHaveBeenCalledOnce();
  });
});
