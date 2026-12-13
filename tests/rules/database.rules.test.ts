import fs from 'node:fs';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  get,
  goOffline,
  ref,
  remove,
  serverTimestamp,
  set,
  update,
  type Database,
} from 'firebase/database';
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest';
import {BOARD_CATEGORIES, BOARD_PRESETS, getBoardPresetById} from '../../src/config/boards.config';
import {NETWORK_CONFIG} from '../../src/config/network.config';
import {createInitialGameState, startMatch} from '../../src/core/rules';
import type {PlayerRole, PlayerSlotState, RoomState} from '../../src/core/types';
import {RealtimeDatabaseTransport, RealtimeQueue} from '../../src/network/firebase.transport';
import {MatchmakingService, resolveCategory} from '../../src/network/matchmaking.service';
import {RoomService} from '../../src/network/room.service';

const CODE = 'ABC234';
const ROOM = `${NETWORK_CONFIG.roomPathPrefix}/${CODE}`;
const QUEUE = `${NETWORK_CONFIG.queuePathPrefix}/${NETWORK_CONFIG.queueBucket}`;
const rulesText = fs.readFileSync('database.rules.json', 'utf8');

let env: RulesTestEnvironment;

/** A database signed in the way the game signs players in. */
function as(uid: string, provider: 'anonymous' | 'google.com' | 'facebook.com' = 'anonymous'): Database {
  const context = env.authenticatedContext(uid, {
    firebase: {sign_in_provider: provider, identities: {}},
  });
  return context.database() as unknown as Database;
}

const slot = (id: string, role: PlayerRole, name: string): PlayerSlotState =>
  ({id, role, name, connected: true, lastSeenAt: 1, left: false}) as PlayerSlotState;

function room(guest: PlayerSlotState | null): RoomState {
  const game = createInitialGameState(getBoardPresetById('standard')!, 'host', 1, false);
  return {
    roomCode: CODE,
    createdAt: 1,
    updatedAt: 1,
    boardSelection: 'standard',
    players: {host: slot('alice', 'host', 'Alice'), guest},
    game: guest ? startMatch(game, 2) : game,
    rematchVotes: {host: 'pending', guest: 'pending'},
  };
}

/** RTDB drops null values, as the client relies on. */
const clean = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

async function seed(path: string, value: unknown): Promise<void> {
  await env.withSecurityRulesDisabled(async (context) => {
    await set(ref(context.database() as unknown as Database, path), value);
  });
}

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-color-link',
    database: {host: '127.0.0.1', port: 9000, rules: rulesText},
  });
});
beforeEach(async () => env.clearDatabase());
afterAll(async () => env.cleanup());

describe('rules match the client configuration', () => {
  it('uses the configured stale time, write gap and queue buckets', () => {
    expect(rulesText).toContain(`>= ${NETWORK_CONFIG.ticketStaleMs}`);
    const gap = Number(/now - data\.val\(\) > (\d+)/.exec(rulesText)![1]);
    expect(gap).toBeLessThan(NETWORK_CONFIG.queueWriteGapMs);
    const buckets = BOARD_CATEGORIES.map((c) => resolveCategory(c.id).bucket);
    expect(rulesText).toContain(`^(${buckets.join('|')})$`);
  });
});

describe('rooms', () => {
  it('lets a signed-in player create a room only as its host', async () => {
    await assertSucceeds(set(ref(as('alice'), ROOM), clean(room(null))));
    await env.clearDatabase();
    await assertFails(set(ref(as('mallory'), ROOM), clean(room(null))));
    const anonymousVisitor = env.unauthenticatedContext().database() as unknown as Database;
    await assertFails(set(ref(anonymousVisitor, ROOM), clean(room(null))));
    await assertFails(get(ref(anonymousVisitor, ROOM)));
  });

  it('stops a stranger from editing or deleting a full room', async () => {
    await seed(ROOM, clean(room(slot('bob', 'guest', 'Bob'))));
    const mallory = as('mallory');
    await assertFails(update(ref(mallory, ROOM), {updatedAt: 5}));
    await assertFails(set(ref(mallory, `${ROOM}/game/phase`), 'finished'));
    await assertFails(set(ref(mallory, `${ROOM}/players/guest`), slot('mallory', 'guest', 'M')));
    await assertFails(remove(ref(mallory, ROOM)));
    await assertFails(get(ref(as('alice'), NETWORK_CONFIG.roomPathPrefix)));
  });

  it('lets a newcomer claim an empty or vacated seat without touching the other one', async () => {
    await seed(ROOM, clean(room(null)));
    const joined = clean(room(slot('bob', 'guest', 'Bob')));
    await assertFails(
      set(ref(as('bob'), ROOM), {...joined, players: {...joined.players, host: slot('bob', 'host', 'x')}}),
    );
    await assertSucceeds(set(ref(as('bob'), ROOM), joined));
    await assertSucceeds(update(ref(as('bob'), `${ROOM}/players/guest`), {left: true}));
    await assertSucceeds(set(ref(as('carol'), ROOM), clean(room(slot('carol', 'guest', 'Carol')))));
  });

  it("keeps the other player's identity out of reach", async () => {
    await seed(ROOM, clean(room(slot('bob', 'guest', 'Bob'))));
    const bob = as('bob');
    await assertFails(set(ref(bob, `${ROOM}/players/host`), slot('bob', 'host', 'Bob')));
    await assertFails(set(ref(bob, `${ROOM}/players/host/name`), 'renamed'));
    await assertFails(set(ref(bob, `${ROOM}/players/host/left`), true));
    await assertFails(set(ref(bob, `${ROOM}/players/host/id`), 'bob'.repeat(2)));
    await assertFails(remove(ref(bob, `${ROOM}/players/host`)));
    await assertFails(remove(ref(bob, ROOM)));
  });

  it('rejects oversized names, unknown fields and out-of-range values', async () => {
    await seed(ROOM, clean(room(slot('bob', 'guest', 'Bob'))));
    const bob = as('bob');
    await assertFails(set(ref(bob, `${ROOM}/players/guest/name`), 'x'.repeat(25)));
    await assertSucceeds(set(ref(bob, `${ROOM}/players/guest/name`), 'x'.repeat(24)));
    await assertFails(set(ref(bob, `${ROOM}/payload`), 'anything'));
    await assertFails(set(ref(bob, `${ROOM}/game/extra`), 'anything'));
    await assertFails(set(ref(bob, `${ROOM}/game/phase`), 'cheating'));
    await assertFails(set(ref(bob, `${ROOM}/game/pieces/0`), {colorId: 'c1', coord: {row: 99, col: 0}, isFixed: false}));
    await assertFails(set(ref(bob, `${ROOM}/rematchVotes/guest`), 'maybe'));
  });
});

describe('queue, presence and account paths', () => {
  const ticket = (uid: string, extra: object = {}) => ({uid, roomCode: CODE, updatedAt: Date.now(), ...extra});

  async function reserve(uid: string): Promise<void> {
    await assertSucceeds(set(ref(as(uid), `${NETWORK_CONFIG.limitPathPrefix}/${uid}`), serverTimestamp()));
  }

  it('requires a recent rate-limit write, spaced by the minimum gap', async () => {
    const publish = () => set(ref(as('alice'), QUEUE), {uid: 'alice', roomCode: CODE, updatedAt: serverTimestamp()});
    await assertFails(publish());
    await reserve('alice');
    await assertSucceeds(publish());
    const limit = ref(as('alice'), `${NETWORK_CONFIG.limitPathPrefix}/alice`);
    await assertFails(set(limit, serverTimestamp()));
    await assertFails(remove(limit));
    await assertFails(set(ref(as('bob'), `${NETWORK_CONFIG.limitPathPrefix}/alice`), serverTimestamp()));
  });

  it('lets a fresh ticket be claimed once, by the claimer only', async () => {
    const waiting = ticket('alice');
    await seed(QUEUE, waiting);
    await reserve('bob');
    await reserve('carol');
    await assertFails(set(ref(as('bob'), QUEUE), {...waiting, claimedBy: 'alice'}));
    await assertFails(set(ref(as('bob'), QUEUE), {...waiting, claimedBy: 'bob', roomCode: 'XYZ789'}));
    await assertSucceeds(set(ref(as('bob'), QUEUE), {...waiting, claimedBy: 'bob'}));
    await assertFails(set(ref(as('carol'), QUEUE), {...waiting, claimedBy: 'carol'}));
  });

  it('protects a waiting ticket, and lets a stale one be taken over', async () => {
    await seed(QUEUE, ticket('alice'));
    await reserve('mallory');
    const mine = {uid: 'mallory', roomCode: CODE, updatedAt: serverTimestamp()};
    await assertFails(set(ref(as('mallory'), QUEUE), mine));
    await assertFails(remove(ref(as('mallory'), QUEUE)));
    await assertSucceeds(remove(ref(as('alice'), QUEUE)));
    await seed(QUEUE, {...ticket('alice'), updatedAt: Date.now() - NETWORK_CONFIG.ticketStaleMs - 1000});
    await assertFails(set(ref(as('mallory'), QUEUE), {...mine, note: 'extra'}));
    await assertSucceeds(set(ref(as('mallory'), QUEUE), mine));
    await assertFails(set(ref(as('mallory'), `${NETWORK_CONFIG.queuePathPrefix}/invented`), mine));
  });

  it('lets players write only their own presence', async () => {
    const path = `${NETWORK_CONFIG.presencePathPrefix}/alice`;
    const entry = {state: 'searching', updatedAt: serverTimestamp()};
    await assertSucceeds(set(ref(as('alice'), path), entry));
    await assertFails(set(ref(as('bob'), path), entry));
    await assertFails(set(ref(as('alice'), path), {...entry, state: 'idle'}));
    await assertSucceeds(get(ref(as('bob'), NETWORK_CONFIG.presencePathPrefix)));
  });

  it('keeps profiles and the leaderboard away from anonymous players', async () => {
    await assertFails(get(ref(as('alice'), 'color-link-leaderboard')));
    await assertSucceeds(get(ref(as('alice', 'google.com'), 'color-link-leaderboard')));
    await assertFails(set(ref(as('alice', 'google.com'), 'color-link-leaderboard/alice'), 999));
    await assertFails(set(ref(as('alice'), 'color-link-profiles/alice/name'), 'A'));
    await assertSucceeds(set(ref(as('alice', 'facebook.com'), 'color-link-profiles/alice/name'), 'A'));
    await assertFails(set(ref(as('bob', 'google.com'), 'color-link-profiles/alice/name'), 'B'));
  });
});

/** The game's own network code against the rules, so the two cannot drift apart. */
describe('the client works under the rules', () => {
  function player(uid: string) {
    const database = as(uid);
    const transport = new RealtimeDatabaseTransport(database);
    transport.resolvePlayerId = async () => uid;
    const rooms = new RoomService(transport);
    return {database, rooms, matchmaking: new MatchmakingService(transport, rooms)};
  }

  /** Lets the presence handlers reach the server before the connection is dropped. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 1000));

  async function until(condition: () => boolean): Promise<void> {
    await expect.poll(condition, {timeout: 20_000, interval: 50}).toBe(true);
  }

  it('plays a room-code game: join, move, reconnect, rematch vote and leave', async () => {
    const alice = player('alice');
    const bob = player('bob');
    const created = await alice.rooms.createRoom('Alice', 'standard');
    if (!created.ok) throw new Error(created.error);
    const {roomCode} = created.room;
    expect((await bob.rooms.joinRoom(roomCode, 'Bob')).ok).toBe(true);
    await until(() => alice.rooms.getContext()?.room.game.phase === 'placement');

    const mover = alice.rooms.getContext()!.room.game.currentTurn === 'host' ? alice : bob;
    expect((await mover.rooms.placeTurn([{colorId: 'c1', coord: {row: 0, col: 0}}])).ok).toBe(true);
    await until(() => bob.rooms.getContext()?.room.game.turnCount === 1);

    const again = player('bob');
    expect((await again.rooms.joinRoom(roomCode, 'Bob', 'bob', 'guest')).ok).toBe(true);
    await again.rooms.concedeMatch();
    await until(() => alice.rooms.getContext()?.room.game.phase === 'finished');
    await alice.rooms.submitRematchVote('rematch');
    await again.rooms.leaveRoom();
    await alice.rooms.leaveRoom();
  });

  it('accepts every board selection the game offers', async () => {
    const alice = player('alice');
    const selections = [
      ...BOARD_PRESETS.map((preset) => preset.id),
      ...BOARD_CATEGORIES.flatMap((c) => (c.randomOption ? [c.randomOption.id] : [])),
    ];
    for (const selection of selections) {
      const created = await alice.rooms.createRoom('Alice', selection);
      expect(created.ok, selection).toBe(true);
      await alice.rooms.leaveRoom();
    }
  }, 60_000);

  it('goes through the proof phase', async () => {
    const alice = player('alice');
    const bob = player('bob');
    const created = await alice.rooms.createRoom('Alice', 'standard');
    if (!created.ok) throw new Error(created.error);
    await bob.rooms.joinRoom(created.room.roomCode, 'Bob');
    await until(() => alice.rooms.getContext()?.room.game.phase === 'placement');
    const game = () => alice.rooms.getContext()!.room.game;
    const bySeat = (role: PlayerRole) => (role === 'host' ? alice : bob);

    const mover = bySeat(game().currentTurn);
    await mover.rooms.placeTurn([{colorId: 'c1', coord: {row: 0, col: 0}}]);
    const caller = mover === alice ? bob : alice;
    await until(() => caller.rooms.getContext()?.room.game.turnCount === 1);
    expect((await caller.rooms.triggerCallImpossible()).ok).toBe(true);
    await until(() => game().phase === 'proof');

    const defender = bySeat(game().defender!);
    await until(() => defender.rooms.getContext()?.room.game.phase === 'proof');
    await defender.rooms.syncProofPaths({c1: [{row: 0, col: 0}, {row: 0, col: 1}]});
    await until(() => (game().proofPaths.c1?.length ?? 0) === 2);
    await defender.rooms.forfeitCurrentProof();
    await until(() => game().phase === 'finished');
    await bob.rooms.leaveRoom();
    await alice.rooms.leaveRoom();
  }, 60_000);

  it('marks a dropped player as disconnected, and removes an unjoined search room', async () => {
    const alice = player('alice');
    const bob = player('bob');
    const bobDb = bob.database;
    const created = await alice.rooms.createRoom('Alice', 'standard');
    if (!created.ok) throw new Error(created.error);
    await bob.rooms.joinRoom(created.room.roomCode, 'Bob');
    await settle();
    goOffline(bobDb);
    await until(() => alice.rooms.getContext()?.room.players.guest?.connected === false);
    await alice.rooms.leaveRoom();

    const carol = player('carol');
    await carol.matchmaking.start('Carol');
    const code = carol.rooms.getContext()!.room.roomCode;
    await settle();
    goOffline(carol.database);
    await env.withSecurityRulesDisabled(async (context) => {
      const db = context.database() as unknown as Database;
      for (const path of [`${NETWORK_CONFIG.roomPathPrefix}/${code}`, QUEUE]) {
        await expect.poll(async () => (await get(ref(db, path))).val(), {timeout: 20_000}).toBeNull();
      }
    });
    void carol.matchmaking.cancel();
  }, 60_000);

  it('leaves no presence entry when it is cleared before the server has answered', async () => {
    const queue = new RealtimeQueue(as('alice'));
    // Connected first: the handler then runs at once, with its write still to come.
    await queue.setPresence('alice', 'playing');
    await settle();
    void queue.setPresence('alice', 'searching');
    await queue.setPresence('alice', null);
    await settle();
    await env.withSecurityRulesDisabled(async (context) => {
      const db = context.database() as unknown as Database;
      expect((await get(ref(db, NETWORK_CONFIG.presencePathPrefix))).val()).toBeNull();
    });
  });

  it('leaves no presence entry when the tab closes while it is being cleared', async () => {
    const database = as('alice');
    const queue = new RealtimeQueue(database);
    await queue.setPresence('alice', 'playing');
    await settle();
    void queue.setPresence('alice', null);
    goOffline(database);
    await settle();
    await env.withSecurityRulesDisabled(async (context) => {
      const db = context.database() as unknown as Database;
      expect((await get(ref(db, NETWORK_CONFIG.presencePathPrefix))).val()).toBeNull();
    });
  });

  it('pairs two matchmaking players and counts them', async () => {
    const alice = player('alice');
    const bob = player('bob');
    const counts: number[] = [];
    const stop = alice.matchmaking.subscribeCounts((c) => counts.push(c.playing));
    await alice.matchmaking.start('Alice');
    expect(alice.matchmaking.getState()).toBe('searching');
    await bob.matchmaking.start('Bob');
    await until(() => alice.matchmaking.getState() === 'matched');
    expect(bob.matchmaking.getState()).toBe('matched');
    await until(() => counts.includes(2));
    stop();
    await bob.rooms.leaveRoom();
    await until(() => alice.rooms.getContext()?.room.game.phase === 'finished');
    await alice.rooms.leaveRoom();
  }, 60_000);

  it('cancels a search and leaves nothing behind', async () => {
    const alice = player('alice');
    await alice.matchmaking.start('Alice');
    await alice.matchmaking.cancel();
    await env.withSecurityRulesDisabled(async (context) => {
      const db = context.database() as unknown as Database;
      for (const path of [NETWORK_CONFIG.queuePathPrefix, NETWORK_CONFIG.roomPathPrefix]) {
        expect((await get(ref(db, path))).val()).toBeNull();
      }
    });
  }, 60_000);
});
