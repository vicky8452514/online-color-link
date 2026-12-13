import fs from 'fs';
import type {IncomingMessage, ServerResponse} from 'http';
import path from 'path';
import {defineConfig, type Plugin} from 'vite';

interface RelaySubscriber {
  res: ServerResponse;
  key: string;
  disconnectPayload?: {
    path: string;
    patch: Record<string, unknown>;
  };
}

/**
 * Lightweight in-memory HTTP + SSE relay active only in Vite dev/preview servers.
 * Enables real cross-context multiplayer sync and Playwright E2E tests when
 * Firebase Realtime Database public credentials are not yet configured.
 */
function localRoomRelayPlugin(): Plugin {
  const store = new Map<string, unknown>();
  const subscribers = new Set<RelaySubscriber>();
  const endpoint = '/__color_link_relay';

  function broadcast(key: string): void {
    const value = store.has(key) ? store.get(key) : null;
    const payload = `data: ${JSON.stringify({key, value})}\n\n`;
    for (const sub of subscribers) {
      if (sub.key === key) {
        try {
          sub.res.write(payload);
        } catch {
          subscribers.delete(sub);
        }
      }
    }
  }

  function applyNestedPatch(rootKey: string, patch: Record<string, unknown>): void {
    const existing = store.get(rootKey);
    if (!existing || typeof existing !== 'object') {
      return;
    }
    const clone = JSON.parse(JSON.stringify(existing)) as Record<string, unknown>;
    for (const [dotPath, val] of Object.entries(patch)) {
      const segments = dotPath.split('/').filter(Boolean);
      let cursor: Record<string, unknown> = clone;
      for (let i = 0; i < segments.length - 1; i += 1) {
        const seg = segments[i];
        if (!cursor[seg] || typeof cursor[seg] !== 'object') {
          cursor[seg] = {};
        }
        cursor = cursor[seg] as Record<string, unknown>;
      }
      const last = segments[segments.length - 1];
      if (last !== undefined) {
        cursor[last] = val;
      }
    }
    store.set(rootKey, clone);
    broadcast(rootKey);
  }

  function attachMiddleware(middlewares: {
    use: (
      path: string,
      handler: (req: IncomingMessage, res: ServerResponse, next: () => void) => void,
    ) => void;
  }): void {
    middlewares.use(endpoint, (req, res, next) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const key = url.searchParams.get('key') ?? '';

      if (req.method === 'GET' && url.pathname === '/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const sub: RelaySubscriber = {res, key};
        const disconnectPath = url.searchParams.get('disconnectPath');
        const disconnectJson = url.searchParams.get('disconnectPatch');
        if (disconnectPath && disconnectJson) {
          try {
            sub.disconnectPayload = {
              path: disconnectPath,
              patch: JSON.parse(disconnectJson) as Record<string, unknown>,
            };
          } catch {
            // Ignore malformed disconnect query payload.
          }
        }
        subscribers.add(sub);
        const initial = store.has(key) ? store.get(key) : null;
        res.write(`data: ${JSON.stringify({key, value: initial})}\n\n`);
        req.on('close', () => {
          subscribers.delete(sub);
          if (sub.disconnectPayload) {
            applyNestedPatch(sub.disconnectPayload.path, {
              ...sub.disconnectPayload.patch,
              'updatedAt': Date.now(),
            });
          }
        });
        return;
      }

      if (req.method === 'GET') {
        const value = store.has(key) ? store.get(key) : null;
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({value}));
        return;
      }

      if (req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          if (req.method === 'DELETE') {
            store.delete(key);
            broadcast(key);
          } else if (req.method === 'PUT') {
            const parsed = raw
              ? (JSON.parse(raw) as {value: unknown; expected?: unknown})
              : {value: null};
            // `expected` turns the write into a compare-and-swap for the matchmaking queue.
            if (
              'expected' in parsed &&
              JSON.stringify(store.get(key) ?? null) !== JSON.stringify(parsed.expected)
            ) {
              res.writeHead(200, {'Content-Type': 'application/json'});
              res.end(JSON.stringify({ok: false}));
              return;
            }
            if (parsed.value === null) {
              store.delete(key);
            } else {
              store.set(key, parsed.value);
            }
            broadcast(key);
          } else if (req.method === 'PATCH') {
            const parsed = raw
              ? (JSON.parse(raw) as {patch: Record<string, unknown>})
              : {patch: {}};
            applyNestedPatch(key, parsed.patch);
          }
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({ok: true}));
        });
        return;
      }

      next();
    });
  }

  return {
    name: 'color-link-local-room-relay',
    configureServer(server) {
      attachMiddleware(server.middlewares);
    },
    configurePreviewServer(server) {
      attachMiddleware(server.middlewares);
    },
  };
}

export default defineConfig(() => {
  return {
    base: './',
    plugins: [
      localRoomRelayPlugin(),
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
