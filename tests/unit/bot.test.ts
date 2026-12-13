import {afterEach, describe, expect, it, vi} from 'vitest';
import {getBoardPresetById} from '../../src/config/boards.config';
import type {BotRequestEnvelope, BotResponseEnvelope} from '../../src/core/ai/ai.interface';
import {handleBotRequest} from '../../src/core/ai/bot';
import {validateProofSolution} from '../../src/core/proof';
import {createInitialGameState} from '../../src/core/rules';
import type {GameState} from '../../src/core/types';
import {type BotWorkerLike, WorkerBotEngine} from '../../src/network/bot.transport';

type Piece = readonly [string, number, number];

function withPieces(base: GameState, pieces: readonly Piece[]): GameState {
  return {
    ...base,
    pieces: [
      ...base.pieces,
      ...pieces.map(([colorId, row, col]) => ({
        colorId,
        coord: {row, col},
        isFixed: false,
        placedBy: null,
      })),
    ],
  };
}

const twinAnchors = createInitialGameState(getBoardPresetById('twin-anchors-xy')!, 'host', 0, true);
const easyBoard = withPieces(twinAnchors, [['c1', 4, 4], ['c1', 4, 6]]);
/** A position the solver cannot settle quickly (found by simulated play). */
const slowBoard = withPieces(twinAnchors, [
  ['c10', 0, 9],
  ['c10', 8, 5],
  ['c5', 3, 1],
  ['c5', 9, 8],
  ['c4', 4, 2],
  ['c4', 8, 4],
  ['c13', 7, 2],
]);

/** In-memory stand-in for a Worker; `respond` decides whether and how it answers. */
class FakeWorker implements BotWorkerLike {
  public onmessage: ((event: {readonly data: BotResponseEnvelope}) => void) | null = null;
  public onerror: ((event: unknown) => void) | null = null;
  public terminated = false;
  public readonly received: BotRequestEnvelope[] = [];

  constructor(private readonly respond: 'answer' | 'hang' | 'fail-to-load') {}

  public postMessage(message: BotRequestEnvelope): void {
    this.received.push(message);
    if (this.respond === 'answer') {
      setTimeout(() => {
        this.onmessage?.({data: {id: message.id, reply: handleBotRequest(message.request)}});
      }, 0);
    } else if (this.respond === 'fail-to-load') {
      setTimeout(() => this.onerror?.(new Error('script failed to load')), 0);
    }
  }

  public terminate(): void {
    this.terminated = true;
  }
}

describe('Bot request handler', () => {
  it('solves within the time limit and returns a valid witness', () => {
    const reply = handleBotRequest({kind: 'solve', board: easyBoard, timeLimitMs: 2_000});
    expect(reply.result.status).toBe('solvable');
    if (reply.result.status === 'solvable') {
      expect(validateProofSolution(easyBoard, reply.result.paths).valid).toBe(true);
    }
  });

  it('stops at the deadline and claims nothing', () => {
    let calls = 0;
    // The first reading sets the deadline; every later reading is far past it.
    const clock = () => (calls++ === 0 ? 0 : 1_000_000);
    const reply = handleBotRequest({kind: 'solve', board: slowBoard, timeLimitMs: 50}, clock);
    expect(reply.result.status).toBe('unknown');
  });
});

describe('Worker bot engine', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs requests through the worker', async () => {
    const worker = new FakeWorker('answer');
    const engine = new WorkerBotEngine(() => worker);
    const result = await engine.solve(easyBoard, 2_000);
    expect(result.status).toBe('solvable');
    expect(worker.received).toHaveLength(1);
    engine.dispose();
    expect(worker.terminated).toBe(true);
  });

  it('replaces a worker that misses its time limit and answers unknown', async () => {
    vi.useFakeTimers();
    const workers: FakeWorker[] = [];
    const engine = new WorkerBotEngine(() => {
      const worker = new FakeWorker(workers.length === 0 ? 'hang' : 'answer');
      workers.push(worker);
      return worker;
    }, 500);

    const stuck = engine.solve(easyBoard, 1_000);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(workers[0].terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await stuck).status).toBe('unknown');
    expect(workers[0].terminated).toBe(true);

    const next = engine.solve(easyBoard, 1_000);
    await vi.advanceTimersByTimeAsync(1);
    expect((await next).status).toBe('solvable');
    expect(workers).toHaveLength(2);
  });

  it('runs on the main thread when workers are unavailable or fail to load', async () => {
    const noWorker = new WorkerBotEngine(() => null);
    expect((await noWorker.solve(easyBoard, 2_000)).status).toBe('solvable');

    let created = 0;
    const broken = new WorkerBotEngine(() => {
      created += 1;
      return new FakeWorker('fail-to-load');
    });
    expect((await broken.solve(easyBoard, 2_000)).status).toBe('solvable');
    expect((await broken.solve(easyBoard, 2_000)).status).toBe('solvable');
    expect(created).toBe(1);
  });
});
