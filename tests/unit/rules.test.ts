import {describe, expect, it} from 'vitest';
import {
  BOARD_PRESETS,
  getBoardPresetById,
  RANDOM_BOARD_ID,
  selectBoardPreset,
} from '../../src/config/boards.config';
import {GAME_CONFIG} from '../../src/config/game.config';
import {getCompletePairs, getRequiredPlacementsForTurn} from '../../src/core/board';
import {
  applyDisconnectTimeout,
  applyRematchVote,
  callImpossible,
  canCallImpossible,
  concedeGame,
  createInitialGameState,
  createRematchGameState,
  evaluatePhaseTimeout,
  forfeitProof,
  placeTurnPieces,
  selectRandomStartingPlayer,
  startMatch,
  submitProof,
  firstProofPaths,
  hasProofBy,
} from '../../src/core/rules';
import {computeRemainingSeconds, formatCountdown} from '../../src/core/timer';
import {RoomService} from '../../src/network/room.service';
import {MockTransport} from './mock.transport';

describe('Core rules engine', () => {
  const standardPreset = BOARD_PRESETS[0];
  const wallPreset = BOARD_PRESETS[1];
  const xyPreset = BOARD_PRESETS[2];

  it('enforces 1 piece on Turn 1 and 2 pieces (same or mixed colors) on Turn 2+', () => {
    let state = createInitialGameState(wallPreset, 'host', 1_000, false);
    expect(state.phase).toBe('waiting');

    state = startMatch(state, 2_000);
    expect(state.phase).toBe('placement');
    expect(state.currentTurn).toBe('host');
    expect(state.phaseDurationSeconds).toBe(GAME_CONFIG.turnDurationSeconds);
    expect(getRequiredPlacementsForTurn(state)).toBe(1);

    // Reject 2 pieces on Turn 1
    const twoOnTurnOne = placeTurnPieces(
      state,
      'host',
      [
        {colorId: 'c1', coord: {row: 0, col: 0}},
        {colorId: 'c3', coord: {row: 0, col: 1}},
      ],
      3_000,
    );
    expect(twoOnTurnOne.ok).toBe(false);

    // Reject placement on wall cell (2,2)
    const wallAttempt = placeTurnPieces(
      state,
      'host',
      [{colorId: 'c1', coord: {row: 2, col: 2}}],
      3_000,
    );
    expect(wallAttempt.ok).toBe(false);

    // Valid Turn 1: single piece of c1
    const turn1 = placeTurnPieces(
      state,
      'host',
      [{colorId: 'c1', coord: {row: 0, col: 0}}],
      3_000,
    );
    expect(turn1.ok).toBe(true);
    if (!turn1.ok) return;

    expect(turn1.state.currentTurn).toBe('guest');
    expect(turn1.state.pieces).toHaveLength(1);
    expect(getRequiredPlacementsForTurn(turn1.state)).toBe(2);
    // Even after 1 single piece, Impossible can be called since every color on board must prove >=6 cells
    expect(canCallImpossible(turn1.state, 'guest')).toBe(true);

    // Reject placing 2 more pieces of c1 (exceeds max 2 pieces per color)
    const exceedLimit = placeTurnPieces(
      turn1.state,
      'guest',
      [
        {colorId: 'c1', coord: {row: 0, col: 5}},
        {colorId: 'c1', coord: {row: 1, col: 5}},
      ],
      4_000,
    );
    expect(exceedLimit.ok).toBe(false);

    // Valid Turn 2: mixed colors c1 (completing pair 1) and c3 (starting unpaired 3)
    const turn2 = placeTurnPieces(
      turn1.state,
      'guest',
      [
        {colorId: 'c1', coord: {row: 0, col: 5}},
        {colorId: 'c3', coord: {row: 5, col: 0}},
      ],
      4_000,
    );
    expect(turn2.ok).toBe(true);
    if (!turn2.ok) return;

    expect(turn2.state.currentTurn).toBe('host');
    expect(getCompletePairs(turn2.state).map((p) => p.colorId)).toEqual(['c1']);
    expect(canCallImpossible(turn2.state, 'host')).toBe(true);

    // Valid Turn 3: two completely different unused colors c6 and c8
    const turn3 = placeTurnPieces(
      turn2.state,
      'host',
      [
        {colorId: 'c6', coord: {row: 8, col: 1}},
        {colorId: 'c8', coord: {row: 8, col: 8}},
      ],
      5_000,
    );
    expect(turn3.ok).toBe(true);
  });

  it('transitions to 120s proof phase on Impossible call and resolves single-game outcome', () => {
    const start = createInitialGameState(standardPreset, 'host', 1_000, true);
    const t1 = placeTurnPieces(start, 'host', [{colorId: 'c1', coord: {row: 0, col: 0}}], 2_000);
    expect(t1.ok).toBe(true);
    if (!t1.ok) return;

    const t2 = placeTurnPieces(
      t1.state,
      'guest',
      [
        {colorId: 'c1', coord: {row: 0, col: 5}},
        {colorId: 'c3', coord: {row: 4, col: 4}},
      ],
      3_000,
    );
    expect(t2.ok).toBe(true);
    if (!t2.ok) return;

    const challenged = callImpossible(t2.state, 'host', 5_000);
    expect(challenged.ok).toBe(true);
    if (!challenged.ok) return;

    expect(challenged.state.phase).toBe('proof');
    expect(challenged.state.challenger).toBe('host');
    expect(challenged.state.defender).toBe('guest');
    expect(challenged.state.phaseDurationSeconds).toBe(GAME_CONFIG.proofDurationSeconds);

    const validPathC1 = [
      {row: 0, col: 0},
      {row: 0, col: 1},
      {row: 0, col: 2},
      {row: 0, col: 3},
      {row: 0, col: 4},
      {row: 0, col: 5},
    ];
    // Omitting unpaired c3 must fail proof validation
    const missingUnpaired = submitProof(challenged.state, 'guest', {c1: validPathC1}, 9_000);
    expect(missingUnpaired.ok).toBe(false);

    // Proving both c1 and unpaired c3 (>=6 cells from (4,4)) succeeds
    const validPathC3 = [
      {row: 4, col: 4},
      {row: 4, col: 5},
      {row: 4, col: 6},
      {row: 4, col: 7},
      {row: 4, col: 8},
      {row: 4, col: 9},
    ];
    const proved = submitProof(
      challenged.state,
      'guest',
      {c1: validPathC1, c3: validPathC3},
      10_000,
    );
    expect(proved.ok).toBe(true);
    if (!proved.ok) return;

    expect(proved.state.phase).toBe('finished');
    expect(proved.state.winner).toBe('guest');
    expect(proved.state.winReason).toBe('proof_success');
  });

  it('awards victory on proof forfeit, proof timeout, turn timeout, and disconnect timeout', () => {
    const start = createInitialGameState(xyPreset, 'host', 0, true);
    expect(getCompletePairs(start).map((p) => p.colorId)).toEqual(['X', 'Y']);

    const turnExpired = evaluatePhaseTimeout(start, GAME_CONFIG.turnDurationSeconds * 1000);
    expect(turnExpired.timedOut).toBe(true);
    expect(turnExpired.state.winner).toBe('guest');
    expect(turnExpired.state.winReason).toBe('turn_timeout');

    const challenged = callImpossible(start, 'host', 10_000);
    expect(challenged.ok).toBe(true);
    if (!challenged.ok) return;

    const forfeited = forfeitProof(challenged.state, 'guest', 20_000);
    expect(forfeited.ok).toBe(true);
    if (forfeited.ok) {
      expect(forfeited.state.winner).toBe('host');
      expect(forfeited.state.winReason).toBe('proof_failed');
    }

    const proofExpired = evaluatePhaseTimeout(
      challenged.state,
      10_000 + GAME_CONFIG.proofDurationSeconds * 1000,
    );
    expect(proofExpired.timedOut).toBe(true);
    expect(proofExpired.state.winner).toBe('host');
    expect(proofExpired.state.winReason).toBe('proof_timeout');

    const disconnected = applyDisconnectTimeout(start, 'guest', 50_000);
    expect(disconnected.winner).toBe('host');
    expect(disconnected.winReason).toBe('disconnect_timeout');

    const conceded = concedeGame(start, 'host', 50_000);
    expect(conceded.ok).toBe(true);
    if (conceded.ok) {
      expect(conceded.state.winner).toBe('guest');
      expect(conceded.state.winReason).toBe('concede');
    }
  });

  it('handles rematch voting, board selector, starting-player swap, and timer formatting', () => {
    const vote1 = applyRematchVote({host: 'pending', guest: 'pending'}, 'host', 'rematch');
    expect(vote1.shouldRestart).toBe(false);

    const vote2 = applyRematchVote(vote1.votes, 'guest', 'rematch');
    expect(vote2.shouldRestart).toBe(true);

    const prev = createInitialGameState(standardPreset, 'host', 1_000, true);
    const picked = selectBoardPreset(RANDOM_BOARD_ID, () => 0.45);
    expect(BOARD_PRESETS).toContain(picked);

    const fortress = getBoardPresetById('fortress-xy')!;
    const rematch = createRematchGameState(prev, fortress, 5_000);
    expect(rematch.startingPlayer).toBe('guest');
    expect(rematch.boardId).toBe('fortress-xy');
    expect(rematch.phase).toBe('placement');

    expect(selectRandomStartingPlayer(() => 0.1)).toBe('host');
    expect(selectRandomStartingPlayer(() => 0.9)).toBe('guest');

    expect(computeRemainingSeconds(1_000, 80, 11_000)).toBe(70);
    expect(formatCountdown(80)).toBe('01:20');
    expect(formatCountdown(120)).toBe('02:00');
    expect(formatCountdown(9)).toBe('00:09');
  });

  it('allows exiting player to rejoin the same room without room_full and applies rematch board choice', async () => {
    let clock = 10_000;
    const transport = new MockTransport();
    const hostService = new RoomService(transport, () => clock, () => 0.1);
    const guestService = new RoomService(transport, () => clock, () => 0.9);
    const thirdPlayer = new RoomService(transport, () => clock);

    const created = await hostService.createRoom('Alice', 'standard');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const code = created.room.roomCode;

    const joined = await guestService.joinRoom(code, 'Bob');
    expect(joined.ok).toBe(true);

    // Third player cannot join while both host and guest are active
    const blocked = await thirdPlayer.joinRoom(code, 'Charlie');
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error).toBe('room_full');
    }

    // Guest explicitly leaves and rejoins the same room code
    await guestService.leaveRoom();
    const rejoined = await guestService.joinRoom(code, 'Bob');
    expect(rejoined.ok).toBe(true);
    if (rejoined.ok) {
      expect(rejoined.role).toBe('guest');
    }

    // Host places 1 piece (Turn 1), Guest places 2 mixed pieces (Turn 2)
    clock += 1_000;
    const m1 = await hostService.placeTurn([{colorId: 'c1', coord: {row: 0, col: 0}}]);
    expect(m1.ok).toBe(true);

    clock += 1_000;
    const m2 = await guestService.placeTurn([
      {colorId: 'c1', coord: {row: 0, col: 5}},
      {colorId: 'c6', coord: {row: 5, col: 5}},
    ]);
    expect(m2.ok).toBe(true);

    // Host calls Impossible, Guest submits valid proof for BOTH c1 and unpaired c6
    clock += 1_000;
    await hostService.triggerCallImpossible();
    const submitted = await guestService.submitProofSolution({
      c1: [
        {row: 0, col: 0},
        {row: 0, col: 1},
        {row: 0, col: 2},
        {row: 0, col: 3},
        {row: 0, col: 4},
        {row: 0, col: 5},
      ],
      c6: [
        {row: 5, col: 5},
        {row: 5, col: 6},
        {row: 5, col: 7},
        {row: 5, col: 8},
        {row: 5, col: 9},
        {row: 6, col: 9},
      ],
    });
    expect(submitted.ok).toBe(true);

    // Rematch with explicitly selected fortress-xy board
    await hostService.submitRematchVote('rematch', 'fortress-xy');
    await guestService.submitRematchVote('rematch', 'fortress-xy');
    expect(hostService.getContext()?.room.game.phase).toBe('placement');
    expect(hostService.getContext()?.room.game.boardId).toBe('fortress-xy');
    expect(hostService.getContext()?.room.game.startingPlayer).toBe('guest');
  });
});

describe('board categories', () => {
  it('groups every preset into exactly one category and resolves random options', async () => {
    const {BOARD_CATEGORIES, BOARD_PRESETS, getBoardCategoryForSelection, getCategoryOptions, selectBoardPreset} =
      await import('../../src/config/boards.config');
    const grouped = BOARD_CATEGORIES.flatMap((c) =>
      getCategoryOptions(c).flatMap((o) => (o.preset ? [o.preset.id] : [])),
    );
    expect(grouped.sort()).toEqual(BOARD_PRESETS.map((p) => p.id).sort());
    expect(getBoardCategoryForSelection('fortress-xy-4').id).toBe('fortress');
    expect(getBoardCategoryForSelection('random-corridor').id).toBe('corridor');
    const pick = selectBoardPreset('random-citadel', () => 0.5);
    expect(getBoardCategoryForSelection(pick.id).id).toBe('citadel');
  });
});

describe('reviewing a finished proof', () => {
  const standardPreset = selectBoardPreset('standard');
  const base = createInitialGameState(standardPreset, 'host', 0, true);
  const path = (row: number) => Array.from({length: 6}, (_, col) => ({row, col}));
  const state = {
    ...base,
    phase: 'finished' as const,
    winner: 'guest' as const,
    winReason: 'proof_success' as const,
    pieces: ['c1', 'c2'].flatMap((colorId, row) =>
      [0, 5].map((col) => ({colorId, isFixed: false, placedBy: 'host' as const, coord: {row, col}})),
    ),
    proofPaths: {c1: path(0), c2: path(1)},
  };

  it('is offered only for the seat that proved its board', () => {
    expect(hasProofBy(state, 'guest')).toBe(true);
    expect(hasProofBy(state, 'host')).toBe(false);
    expect(hasProofBy({...state, winReason: 'proof_failed'}, 'guest')).toBe(false);
  });

  it('reveals the paths one colour at a time', () => {
    expect(Object.keys(firstProofPaths(state, 1))).toHaveLength(1);
    expect(firstProofPaths(state, 2)).toEqual(state.proofPaths);
  });
});
