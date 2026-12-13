import {AI_CONFIG} from '../config/ai.config';
import type {
  BotAction,
  BotEngine,
  BotReply,
  BotRequest,
  BotRequestEnvelope,
  BotResponseEnvelope,
  DecideRequest,
} from '../core/ai/ai.interface';
import {botTimeLimitMs, handleBotRequest, timeoutReply} from '../core/ai/bot';
import type {SolveResult, SolverBoard} from '../core/ai/solver';
import type {ProofPaths} from '../core/types';

/** The part of the browser Worker API the engine uses, so tests can pass a fake. */
export interface BotWorkerLike {
  onmessage: ((event: {readonly data: BotResponseEnvelope}) => void) | null;
  onerror: ((event: unknown) => void) | null;
  postMessage(message: BotRequestEnvelope): void;
  terminate(): void;
}

export function createBrowserBotWorker(): BotWorkerLike | null {
  if (typeof Worker === 'undefined') {
    return null;
  }
  try {
    return new Worker(new URL('../core/ai/bot.worker.ts', import.meta.url), {
      type: 'module',
    }) as unknown as BotWorkerLike;
  } catch {
    return null;
  }
}

interface PendingRequest {
  readonly request: BotRequest;
  readonly resolve: (reply: BotReply) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Sends bot work to a Web Worker so long searches never freeze the page. A worker that misses
 * a request's time limit (plus a grace period) is terminated and replaced, and the request gets
 * the safe "claim nothing" reply. Without worker support the work runs on the main thread.
 */
export class WorkerBotEngine implements BotEngine {
  private worker: BotWorkerLike | null = null;
  private workerUnavailable = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();

  constructor(
    private readonly createWorker: () => BotWorkerLike | null = createBrowserBotWorker,
    private readonly graceMs: number = AI_CONFIG.worker.hardTimeoutGraceMs,
  ) {}

  public run(request: BotRequest): Promise<BotReply> {
    const worker = this.ensureWorker();
    if (!worker) {
      return new Promise((resolve) => {
        setTimeout(() => resolve(handleBotRequest(request)), 0);
      });
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.replaceStuckWorker(), request.timeLimitMs + this.graceMs);
      this.pending.set(id, {request, resolve, timer});
      worker.postMessage({id, request});
    });
  }

  public async solve(
    board: SolverBoard,
    timeLimitMs: number,
    hint?: ProofPaths,
  ): Promise<SolveResult> {
    const reply = await this.run({kind: 'solve', board, timeLimitMs, hint});
    return reply.kind === 'solve' ? reply.result : {status: 'unknown', nodes: 0};
  }

  public async decide(request: Omit<DecideRequest, 'kind' | 'timeLimitMs'>): Promise<BotAction> {
    const timeLimitMs = botTimeLimitMs(request.state, request.role, request.difficulty);
    const reply = await this.run({...request, kind: 'decide', timeLimitMs});
    return reply.kind === 'decide' ? reply.action : {type: 'wait'};
  }

  public dispose(): void {
    this.stopWorker((pending) => timeoutReply(pending.request));
  }

  private ensureWorker(): BotWorkerLike | null {
    if (this.worker || this.workerUnavailable) {
      return this.worker;
    }
    const worker = this.createWorker();
    if (!worker) {
      this.workerUnavailable = true;
      return null;
    }
    worker.onmessage = (event) => this.handleResponse(event.data);
    // A worker script that cannot load is not retried: finish its work here instead.
    worker.onerror = () => {
      this.workerUnavailable = true;
      this.stopWorker((pending) => handleBotRequest(pending.request));
    };
    this.worker = worker;
    return worker;
  }

  private handleResponse(response: BotResponseEnvelope): void {
    const pending = this.pending.get(response.id);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.pending.delete(response.id);
    pending.resolve('reply' in response ? response.reply : timeoutReply(pending.request));
  }

  private replaceStuckWorker(): void {
    this.stopWorker((pending) => timeoutReply(pending.request));
  }

  private stopWorker(settle: (pending: PendingRequest) => BotReply): void {
    this.worker?.terminate();
    this.worker = null;
    const unsettled = [...this.pending.values()];
    this.pending.clear();
    for (const pending of unsettled) {
      clearTimeout(pending.timer);
      pending.resolve(settle(pending));
    }
  }
}
