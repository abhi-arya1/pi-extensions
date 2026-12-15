import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

const modelId = 'gpt-6.3-astra';

function supportsFast(model: ExtensionContext['model']) {
  return model?.provider === 'openai-codex' && model.id === modelId;
}

export default function fastMode(pi: ExtensionAPI) {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
  const flag = join(agentDir, 'codex-fast.enabled');
  let enabled = false;

  function updateStatus(ctx: ExtensionContext, model = ctx.model) {
    ctx.ui.setStatus('codex-fast', enabled && supportsFast(model) ? 'fast' : undefined);
  }

  pi.on('session_start', (_, ctx) => {
    enabled = existsSync(flag);
    updateStatus(ctx);
  });
  pi.on('model_select', ({ model }, ctx) => updateStatus(ctx, model));

  pi.registerCommand('fast', {
    description: 'Toggle persistent GPT-6.3 Astra priority on OpenAI Codex (increased usage)',
    async handler(args, ctx) {
      if (args.trim()) {
        ctx.ui.notify('Usage: /fast', 'warning');
        return;
      }
      if (!supportsFast(ctx.model)) {
        ctx.ui.notify('Fast requires /model openai-codex/' + modelId, 'warning');
        return;
      }
      const next = !enabled;
      try {
        if (next) writeFileSync(flag, '', { flag: 'a', mode: 0o600 });
        else rmSync(flag, { force: true });
      } catch (error) {
        enabled = false;
        updateStatus(ctx);
        ctx.ui.notify(`Fast off for this session. Could not save preference: ${error}`, 'error');
        return;
      }
      enabled = next;
      updateStatus(ctx);
      ctx.ui.notify(enabled ? 'Fast on until toggled off (increased usage).' : 'Fast off.', 'info');
    },
  });

  pi.on('before_provider_request', ({ payload }, ctx) => {
    if (!enabled || !supportsFast(ctx.model)) return;
    if (payload && typeof payload === 'object' && 'model' in payload && payload.model === modelId) {
      // The UI's payload observer can run before or after this extension.
      pi.events.emit('pi-extensions:fast-request', 'priority');
      return { ...payload, service_tier: 'priority' };
    }
  });
}
