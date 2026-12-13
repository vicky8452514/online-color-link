import type {BotRequestEnvelope, BotResponseEnvelope} from './ai.interface';
import {handleBotRequest} from './bot';

/** The two members of the dedicated worker scope this entry point uses. */
interface BotWorkerScope {
  onmessage: ((event: {readonly data: BotRequestEnvelope}) => void) | null;
  postMessage(message: BotResponseEnvelope): void;
}

const scope = self as unknown as BotWorkerScope;

scope.onmessage = (event) => {
  const {id, request} = event.data;
  try {
    scope.postMessage({id, reply: handleBotRequest(request)});
  } catch (error) {
    scope.postMessage({id, error: error instanceof Error ? error.message : String(error)});
  }
};
