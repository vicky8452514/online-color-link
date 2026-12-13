import {RANDOM_BOARD_ID} from './boards.config';

export interface FirebasePublicConfig {
  readonly apiKey: string;
  readonly authDomain: string;
  readonly databaseURL: string;
  readonly projectId: string;
  readonly storageBucket: string;
  readonly messagingSenderId: string;
  readonly appId: string;
}

export interface NetworkConfig {
  readonly firebase: FirebasePublicConfig;
  /** App Check stays off while the site key is empty. */
  readonly appCheck: {readonly siteKey: string; readonly debugToken: string};
  readonly roomPathPrefix: string;
  /** Off unless VITE_MATCHMAKING_ENABLED is 'true': it needs database rules that allow the queue. */
  readonly matchmakingEnabled: boolean;
  readonly queuePathPrefix: string;
  readonly presencePathPrefix: string;
  readonly limitPathPrefix: string;
  /** A queue ticket older than this is ignored. */
  readonly ticketStaleMs: number;
  /** Client-side gap between queue writes; must exceed the gap the database rules require. */
  readonly queueWriteGapMs: number;
  readonly ticketRefreshMs: number;
  /** How long a claimed ticket waits for the claimer to join before it is offered again. */
  readonly claimTimeoutMs: number;
  readonly claimAttempts: number;
  /** Searching time before the player is asked whether to play the computer instead. */
  readonly matchPromptMs: number;
  /** Bucket for players without a category preference; categories use their own id. */
  readonly queueBucket: string;
  /** Online players needed before a board category can be chosen. */
  readonly categoryChoiceThreshold: number;
  readonly matchmakingBoardSelection: string;
  readonly reconnectGraceSeconds: number;
  readonly heartbeatIntervalMs: number;
  readonly authTimeoutMs: number;
  readonly localRelayEndpoint: string;
  readonly localRelayPollMs: number;
  readonly sessionStorageKey: string;
  readonly roomQueryParam: string;
}

function readEnv(key: string): string {
  const env = (import.meta as unknown as {env?: Record<string, string | undefined>}).env;
  return env?.[key]?.trim() ?? '';
}

export const NETWORK_CONFIG: NetworkConfig = {
  firebase: {
    apiKey: readEnv('VITE_FIREBASE_API_KEY'),
    authDomain: readEnv('VITE_FIREBASE_AUTH_DOMAIN'),
    databaseURL: readEnv('VITE_FIREBASE_DATABASE_URL'),
    projectId: readEnv('VITE_FIREBASE_PROJECT_ID'),
    storageBucket: readEnv('VITE_FIREBASE_STORAGE_BUCKET'),
    messagingSenderId: readEnv('VITE_FIREBASE_MESSAGING_SENDER_ID'),
    appId: readEnv('VITE_FIREBASE_APP_ID'),
  },
  appCheck: {
    siteKey: readEnv('VITE_FIREBASE_APPCHECK_SITE_KEY'),
    debugToken: readEnv('VITE_FIREBASE_APPCHECK_DEBUG_TOKEN'),
  },
  roomPathPrefix: 'color-link-rooms',
  matchmakingEnabled: readEnv('VITE_MATCHMAKING_ENABLED') === 'true',
  queuePathPrefix: 'color-link-queue',
  presencePathPrefix: 'color-link-presence',
  limitPathPrefix: 'color-link-limits',
  ticketStaleMs: 15000,
  queueWriteGapMs: 3500,
  ticketRefreshMs: 5000,
  claimTimeoutMs: 10000,
  claimAttempts: 3,
  matchPromptMs: 60000,
  queueBucket: 'any',
  categoryChoiceThreshold: 10,
  matchmakingBoardSelection: RANDOM_BOARD_ID,
  reconnectGraceSeconds: 45,
  heartbeatIntervalMs: 5000,
  authTimeoutMs: 5000,
  localRelayEndpoint: '/__color_link_relay',
  localRelayPollMs: 1000,
  sessionStorageKey: 'color-link-session-v1',
  roomQueryParam: 'room',
};

export function isFirebaseConfigured(config: FirebasePublicConfig = NETWORK_CONFIG.firebase): boolean {
  return Boolean(config.apiKey && config.databaseURL && config.projectId);
}
