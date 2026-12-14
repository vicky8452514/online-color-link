import type {BotDifficulty} from '../core/ai/ai.interface';

export interface SolverConfig {
  /** Search steps allowed for the final exhaustive pass before the answer becomes "unknown". */
  readonly nodeBudget: number;
  /** Randomised short searches tried first; they find easy witnesses quickly. */
  readonly quickAttempts: number;
  /** Search steps allowed for each randomised short search. */
  readonly quickNodeBudget: number;
  /** Short searches that keep still-valid paths from an earlier witness and route the rest. */
  readonly hintAttempts: number;
  /** How many search steps run between two wall-clock deadline checks. */
  readonly deadlineCheckInterval: number;
}

export interface WorkerConfig {
  /** Extra wait past a request's own time limit before the worker is treated as stuck. */
  readonly hardTimeoutGraceMs: number;
}

export interface DifficultyConfig {
  /** Total thinking time for one placement turn. */
  readonly thinkTimeMs: number;
  /** Part of the thinking time spent checking whether the board is already impossible. */
  readonly callCheckMs: number;
  /** Chance to overlook a board it has proven impossible and keep placing. */
  readonly missImpossibleChance: number;
  /** Chance to play a random move without checking that it keeps the board solvable. */
  readonly blunderChance: number;
  /** Random candidate moves examined each turn. */
  readonly candidateCount: number;
  /** Solver time for each candidate move. */
  readonly candidateCheckMs: number;
  /** Chance that a candidate piece goes on a cell the current witness does not use. */
  readonly offWitnessBias: number;
  /** Moves built from the current witness that are safe without a search (0 turns this off). */
  readonly constructiveCandidates: number;
  /** Safe moves scored by how few safe placements they leave the opponent (0 turns this off). */
  readonly lookaheadCandidates: number;
  /** Lowest-scoring of those moves checked for leaving the opponent no provable turn at all. */
  readonly killCheckCandidates: number;
  /** Random opponent turns searched in that check once the quick construction finds none. */
  readonly killCheckReplies: number;
  /** Solver time for each of those opponent turns. */
  readonly killCheckMs: number;
  /** The move is picked at random among this many best-scoring safe moves. */
  readonly pickFromTop: number;
  /** Call "impossible" when no safe move exists and the board could not be proven solvable. */
  readonly callWhenStuck: boolean;
}

export interface AiConfig {
  readonly solver: SolverConfig;
  readonly worker: WorkerConfig;
  /** Time the computer may spend proving a position after the opponent calls "impossible". */
  readonly proofTimeMs: number;
  /** Shortest visible pause before the computer moves, so its turns do not flash by. */
  readonly minThinkMs: number;
  /** Delay between colours while the computer's proof is drawn on the finished board. */
  readonly proofRevealStepMs: number;
  /** Start cells tried when building a safe move opens a new colour in free space. */
  readonly openingTries: number;
  readonly difficulty: Readonly<Record<BotDifficulty, DifficultyConfig>>;
}

export const AI_CONFIG: AiConfig = {
  solver: {
    nodeBudget: 400_000,
    quickAttempts: 8,
    quickNodeBudget: 4_000,
    hintAttempts: 2,
    deadlineCheckInterval: 1_024,
  },
  worker: {
    hardTimeoutGraceMs: 3_000,
  },
  proofTimeMs: 60_000,
  minThinkMs: 900,
  proofRevealStepMs: 450,
  openingTries: 6,
  difficulty: {
    easy: {
      thinkTimeMs: 1_500,
      callCheckMs: 150,
      missImpossibleChance: 0.35,
      blunderChance: 0.2,
      candidateCount: 12,
      candidateCheckMs: 40,
      offWitnessBias: 0.5,
      constructiveCandidates: 0,
      lookaheadCandidates: 0,
      killCheckCandidates: 0,
      killCheckReplies: 0,
      killCheckMs: 0,
      pickFromTop: 12,
      callWhenStuck: false,
    },
    normal: {
      thinkTimeMs: 4_000,
      callCheckMs: 1_500,
      missImpossibleChance: 0,
      blunderChance: 0,
      candidateCount: 40,
      candidateCheckMs: 60,
      offWitnessBias: 0.7,
      constructiveCandidates: 30,
      lookaheadCandidates: 0,
      killCheckCandidates: 0,
      killCheckReplies: 0,
      killCheckMs: 0,
      pickFromTop: 3,
      callWhenStuck: true,
    },
    hard: {
      thinkTimeMs: 12_000,
      callCheckMs: 5_000,
      missImpossibleChance: 0,
      blunderChance: 0,
      candidateCount: 80,
      candidateCheckMs: 80,
      offWitnessBias: 0.7,
      constructiveCandidates: 60,
      lookaheadCandidates: 40,
      killCheckCandidates: 10,
      killCheckReplies: 24,
      killCheckMs: 60,
      pickFromTop: 1,
      callWhenStuck: true,
    },
  },
};
