import { readdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { getPackageDir, VERSION, type ExtensionAPI } from '@earendil-works/pi-coding-agent';

type Codex = {
  getOpenAICodexWebSocketDebugStats(id: string): {
    websocketFallbackActive?: boolean;
    sseFallbacks: number;
  } | undefined;
  resetOpenAICodexWebSocketDebugStats(id: string): void;
};

export const SUPPORTED_VERSIONS = new Set(['1.10.0', '1.11.0', '1.12.0']);

// Pi 1.10.0–1.12.0 keeps its fallback flag in the bundled provider, not the
// standalone pi-ai module. Its session-scoped stats reset also clears that
// flag. Only use the running CLI's own build; leave other versions and SDK
// hosts untouched.
function bundledCodex(): Codex | undefined {
  if (!SUPPORTED_VERSIONS.has(VERSION) || !process.argv[1]) return;
  try {
    const bundle = join(getPackageDir(), 'dist', 'bundle');
    const cli = realpathSync(process.argv[1]);
    if (cli !== join(bundle, 'cli.js')) return;
    const dir = join(bundle, 'chunks');
    const files = readdirSync(dir).filter(name => /^openai-codex-responses-[A-Z0-9]+\.js$/.test(name));
    if (files.length !== 1) return;
    const api = createRequire(cli)(join(dir, files[0]));
    if (typeof api.getOpenAICodexWebSocketDebugStats === 'function' &&
        typeof api.resetOpenAICodexWebSocketDebugStats === 'function') return api;
  } catch {
    // Recovery is optional; an unavailable provider must never block a request.
  }
}

export function registerRecovery(pi: ExtensionAPI, load = bundledCodex, now = Date.now) {
  let provider: Codex | null | undefined;
  const retryAt = new Map<string, number>();
  pi.on('before_provider_request', (_, ctx) => {
    if (ctx.model?.provider !== 'openai-codex' || ctx.model.api !== 'openai-codex-responses') return;
    const id = ctx.sessionManager.getSessionId();
    if (!id) return; // A missing ID would reset every session.
    if (provider === undefined) provider = load() ?? null;
    if (!provider) return;
    const stats = provider.getOpenAICodexWebSocketDebugStats(id);
    if (!stats?.websocketFallbackActive) return;

    // A dropped stream can reconnect on the next request. If Pi already fell
    // back before streaming, give HTTP a minute before probing a blocked route.
    const time = now();
    if (!retryAt.has(id) && stats.sseFallbacks) retryAt.set(id, time + 60_000);
    if (time < (retryAt.get(id) ?? 0)) return;
    retryAt.set(id, time + 300_000);
    provider.resetOpenAICodexWebSocketDebugStats(id);
  });
}

export default function codexRecovery(pi: ExtensionAPI) {
  registerRecovery(pi);
}
