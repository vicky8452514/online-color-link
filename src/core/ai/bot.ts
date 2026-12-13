import type {BotReply, BotRequest} from './ai.interface';
import {solveProof} from './solver';

/** Answers one bot request; the deadline from `timeLimitMs` is the only search limit. */
export function handleBotRequest(
  request: BotRequest,
  now: () => number = () => Date.now(),
): BotReply {
  switch (request.kind) {
    case 'solve':
      return {
        kind: 'solve',
        result: solveProof(request.board, {
          hint: request.hint,
          now,
          deadline: now() + request.timeLimitMs,
          nodeBudget: Number.MAX_SAFE_INTEGER,
        }),
      };
  }
}

/** Safe answer used when the worker misses its deadline or fails: claim nothing. */
export function timeoutReply(request: BotRequest): BotReply {
  switch (request.kind) {
    case 'solve':
      return {kind: 'solve', result: {status: 'unknown', nodes: 0}};
  }
}
