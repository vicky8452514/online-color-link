import type {ProofPaths} from '../types';
import type {SolveResult, SolverBoard} from './solver';

export type BotDifficulty = 'easy' | 'normal' | 'hard';

/** Work the computer opponent can run. Every request carries its own time limit. */
export interface SolveRequest {
  readonly kind: 'solve';
  readonly timeLimitMs: number;
  readonly board: SolverBoard;
  readonly hint?: ProofPaths;
}

export type BotRequest = SolveRequest;

export interface SolveReply {
  readonly kind: 'solve';
  readonly result: SolveResult;
}

export type BotReply = SolveReply;

/** Messages between the page and the bot worker. */
export interface BotRequestEnvelope {
  readonly id: number;
  readonly request: BotRequest;
}

export type BotResponseEnvelope =
  | {readonly id: number; readonly reply: BotReply}
  | {readonly id: number; readonly error: string};

/** Runs computer-opponent work, off the main thread when the browser allows it. */
export interface BotEngine {
  run(request: BotRequest): Promise<BotReply>;
  solve(board: SolverBoard, timeLimitMs: number, hint?: ProofPaths): Promise<SolveResult>;
  dispose(): void;
}
