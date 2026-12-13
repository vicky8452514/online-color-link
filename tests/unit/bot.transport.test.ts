import {describe, expect, it} from 'vitest';
import {
  canPlaceEndpoint,
  getAvailablePlayerColors,
  getRequiredPlacementsForTurn,
} from '../../src/core/board';
import type {GameState, PiecePlacement} from '../../src/core/types';
import {BotRoomTransport, WorkerBotEngine} from '../../src/network/bot.transport';
import {RoomService} from '../../src/network/room.service';
import {MockTransport} from './mock.transport';

async function waitFor(condition: () => boolean, timeoutMs = 20_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('timed out waiting for the computer');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function setup(startingRoll: number) {
  const network = new MockTransport();
  const transport = new BotRoomTransport(network, new WorkerBotEngine(() => null), {minThinkMs: 0});
  const service = new RoomService(transport, () => Date.now(), () => startingRoll);
  const game = (): GameState => service.getContext()!.room.game;
  return {network, transport, service, game};
}

/** A legal turn for the player: random colours on random empty cells. */
function randomTurn(state: GameState, seed: number): PiecePlacement[] {
  let value = seed;
  const rng = () => {
    value = (value * 1664525 + 1013904223) % 4294967296;
    return value / 4294967296;
  };
  const placements: PiecePlacement[] = [];
  while (placements.length < getRequiredPlacementsForTurn(state)) {
    const colors = getAvailablePlayerColors(state, placements);
    const coord = {row: Math.floor(rng() * state.gridSize), col: Math.floor(rng() * state.gridSize)};
    const taken = placements.some((p) => p.coord.row === coord.row && p.coord.col === coord.col);
    if (!taken && canPlaceEndpoint(state, coord)) {
      placements.push({colorId: colors[Math.floor(rng() * colors.length)], coord});
    }
  }
  return placements;
}

describe('Single-player rooms', () => {
  it('plays the computer seat through a whole game, agrees to a rematch and cleans up', async () => {
    const {transport, service, game} = setup(0.1);
    const created = await service.createBotRoom('Me', 'Computer', 'standard', 'easy');
    expect(created.ok).toBe(true);
    const context = service.getContext()!;
    expect(context.role).toBe('host');
    expect(context.room.bot).toEqual({role: 'guest', difficulty: 'easy'});
    expect(game().phase).toBe('placement');

    for (let turn = 0; turn < 40 && game().phase !== 'finished'; turn += 1) {
      await waitFor(
        () =>
          game().phase === 'finished' ||
          (game().phase === 'placement' && game().currentTurn === 'host') ||
          (game().phase === 'proof' && game().defender === 'host'),
      );
      const state = game();
      if (state.phase === 'proof') {
        await service.forfeitCurrentProof();
      } else if (state.phase === 'placement') {
        if (getRequiredPlacementsForTurn(state) === 0) {
          await service.triggerCallImpossible();
        } else {
          expect((await service.placeTurn(randomTurn(state, turn + 1))).ok).toBe(true);
        }
      }
    }
    expect(game().phase).toBe('finished');
    expect(game().winner).not.toBeNull();

    await waitFor(() => service.getContext()!.room.rematchVotes.guest === 'rematch');
    await service.submitRematchVote('rematch');
    await waitFor(() => game().phase === 'placement' && game().turnCount === 0);

    const code = service.getContext()!.room.roomCode;
    await service.leaveRoom();
    let gone = false;
    await waitFor(() => {
      void transport.getRoom(code).then((room) => {
        gone = room === null;
      });
      return gone;
    });
  }, 60_000);

  it('proves its own move when the player calls impossible', async () => {
    const {service, game} = setup(0.9);
    await service.createBotRoom('Me', 'Computer', 'standard', 'hard');
    expect(game().startingPlayer).toBe('guest');
    await waitFor(() => game().currentTurn === 'host');
    expect((await service.triggerCallImpossible()).ok).toBe(true);
    await waitFor(() => game().phase === 'finished');
    expect(game().winner).toBe('guest');
    expect(game().winReason).toBe('proof_success');
  }, 60_000);

  it('keeps online rooms on the wrapped transport', async () => {
    const {network, service} = setup(0.1);
    const created = await service.createRoom('Host', 'standard');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(await network.getRoom(created.room.roomCode)).not.toBeNull();
    expect(created.room.bot).toBeUndefined();
  });
});
