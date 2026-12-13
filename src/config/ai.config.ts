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

export interface AiConfig {
  readonly solver: SolverConfig;
  readonly worker: WorkerConfig;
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
};
