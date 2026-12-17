import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { agentById } from '../agent-data.js';
import { resolveInputs } from '../agent-launch.js';
import {
  catalogEntriesFromMetadata,
  modelSupportsVision,
} from '../model-capabilities.js';
import {
  defaults,
  modelIds,
  object,
  origin,
  parseOptions,
  positiveInteger,
  readJson,
  value,
  writeJson,
} from './common.js';

const owned = (command) => {
  if (typeof command !== 'string') return false;
  if (/subconscious-hook\.(?:sh|cjs)/.test(command)) return true;
  const encoded = /-EncodedCommand ([A-Za-z0-9+/=]+)$/i.exec(command)?.[1];
  return Boolean(
    encoded &&
      Buffer.from(encoded, 'base64')
        .toString('utf16le')
        .startsWith('# SUBC_WINDOWS_HOOK\n'),
  );
};
const providerName = 'Subconscious Gateway';
const isPositiveInteger = (value) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const isPrice = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

function piModelCost(cost) {
  if (!cost || typeof cost !== 'object' || Array.isArray(cost)) return null;
  if (![cost.input, cost.output, cost.cache_read].every(isPrice)) return null;
  return {
    input: cost.input,
    output: cost.output,
    cacheRead: cost.cache_read,
    cacheWrite: 0,
  };
}

function piModelInput(entry, id) {
  const input = entry?.modalities?.input;
  const supported = Array.isArray(input)
    ? input.filter((item) => item === 'text' || item === 'image')
    : [];
  if (supported.length) return supported;
  return modelSupportsVision(id) ? ['text', 'image'] : undefined;
}
const exists = async (file) => {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
};

// Hook hosts expect command strings. Keep paths and credentials out of shell
// syntax: PowerShell decodes data, then invokes Node with an argv array.
export function windowsHookCommand(
  client,
  script,
  config,
  node = process.execPath,
) {
  const data = Buffer.from(
    JSON.stringify({ client, script, config, node }),
  ).toString('base64');
  const source = `# SUBC_WINDOWS_HOOK\n$d = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}')) | ConvertFrom-Json\n& $d.node $d.script $d.client $d.config\nexit 0`;
  return `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(source, 'utf16le').toString('base64')}`;
}

export function mergeHooks(document, client, command) {
  const result = structuredClone(object(document, 'hooks configuration'));
  const hooks = object(result.hooks ?? {}, 'hooks');
  for (const [event, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries))
      throw new Error(`hooks.${event} must be an array; leaving it unchanged`);
    const kept = [];
    for (const entry of entries) {
      object(entry, `hooks.${event} entry`);
      if (Array.isArray(entry.hooks)) {
        for (const hook of entry.hooks) object(hook, `hooks.${event} command`);
        const filtered = entry.hooks.filter((hook) => !owned(hook.command));
        if (filtered.length || entry.hooks.length === 0)
          kept.push({ ...entry, hooks: filtered });
      } else if (entry.hooks !== undefined) {
        throw new Error(
          `hooks.${event}.hooks must be an array; leaving it unchanged`,
        );
      } else if (!owned(entry.command)) kept.push(entry);
    }
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  // Only Copilot still gets a hook: UserPromptSubmit. Codex hooks and the
  // Copilot PreCompact hook from older versions are stripped above.
  if (command && client === 'copilot') {
    const hook = { type: 'command', command, timeout: 5 };
    hooks.UserPromptSubmit = [...(hooks.UserPromptSubmit || []), hook];
  }
  result.hooks = hooks;
  return result;
}

export async function windowsSetup(
  id,
  action,
  argv,
  environment,
  { home = os.homedir(), log = console.log } = {},
) {
  const schema = { '--gateway-url': 1, '--api-key': 1, '--model': 1 };
  if (id === 'copilot')
    Object.assign(schema, {
      '--vscode-app': 1,
      '--max-input-tokens': 1,
      '--max-output-tokens': 1,
    });
  if (id === 'pi')
    Object.assign(schema, { '--context-window': 1, '--max-tokens': 1 });
  const { options } = parseOptions(argv, schema, { strict: true });
  const agent = agentById(id);
  const env = resolveInputs(
    agent,
    {
      ...environment,
      ...(options['--model'] ? { MODEL: options['--model'] } : {}),
    },
    {},
    { strict: false },
  );
  const gatewayUrl = origin(
    options['--gateway-url'] || value(env, 'GATEWAY_URL', defaults.baseUrl),
  );
  const apiKey = options['--api-key'] || value(env, 'API_KEY');
  const installing = action === 'install';
  const removing = action === 'uninstall';
  const needsKey = ['copilot', 'pi'].includes(id);
  if (installing && needsKey && !apiKey)
    throw new Error('An API key is required for setup. Run subc login first.');

  if (id === 'codex') {
    // Codex is launch-only. Older versions merged compaction hooks into
    // hooks.json; install and uninstall both remove them and keep the user's.
    const dir = env.CODEX_DIR || env.CODEX_HOME || path.join(home, '.codex');
    const hooksFile = path.join(dir, 'hooks.json');
    const legacy = [
      path.join(dir, 'hooks', 'subconscious-hook.cjs'),
      path.join(dir, 'subconscious-windows.json'),
    ];
    const present = await exists(hooksFile);
    const document = present ? await readJson(hooksFile, {}) : {};
    const merged = mergeHooks(document, id, null);
    const changed =
      present && JSON.stringify(merged) !== JSON.stringify(document);
    const leftovers = [];
    for (const file of legacy) if (await exists(file)) leftovers.push(file);
    if (action === 'status') {
      log(
        `codex: ${changed || leftovers.length ? 'old Subconscious hooks present' : 'no Subconscious hooks'} (${hooksFile})`,
      );
      return 0;
    }
    if (changed) await writeJson(hooksFile, merged);
    for (const file of legacy) await fs.rm(file, { force: true });
    log('codex: launch-only; old Subconscious hooks removed.');
    return 0;
  }
  if (id === 'copilot') {
    const dir = path.join(home, '.copilot');
    const hooksFile = path.join(dir, 'hooks', 'subconscious-hooks.json');
    // Pending-compaction markers from the PreCompact hook of older versions.
    const pending = path.join(dir, 'subconscious-compact-pending');
    const script = path.join(dir, 'hooks', 'subconscious-hook.cjs');
    const config = path.join(dir, 'subconscious-windows.json');
    const document = await readJson(hooksFile, {});
    // Validate all existing user configuration before writing any files.
    const merged = mergeHooks(
      document,
      id,
      installing ? windowsHookCommand(id, script, config) : null,
    );
    const apps = ['Code', 'Code - Insiders', 'VSCodium'];
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    let app = options['--vscode-app'] || env.VSCODE_APP;
    if (app && !apps.includes(app))
      throw new Error(
        '--vscode-app must be Code, Code - Insiders, or VSCodium',
      );
    if (!app) {
      for (const candidate of apps)
        if (await exists(path.join(appData, candidate, 'User'))) {
          app = candidate;
          break;
        }
      app ||= 'Code';
    }
    const providerFile = path.join(
      appData,
      app,
      'User',
      'chatLanguageModels.json',
    );
    const current = await readJson(providerFile, []);
    if (!Array.isArray(current))
      throw new Error(
        `${providerFile} must be a JSON array; leaving it unchanged`,
      );
    for (const provider of current) object(provider, 'language model provider');
    const providers = current.filter(
      (provider) => provider.name !== providerName,
    );
    if (installing) {
      const context = positiveInteger(
        options['--max-input-tokens'] || value(env, 'COPILOT_MAX_INPUT_TOKENS'),
        'max-input-tokens',
      );
      const maxTokens = positiveInteger(
        options['--max-output-tokens'] ||
          value(env, 'COPILOT_MAX_OUTPUT_TOKENS'),
        'max-output-tokens',
      );
      providers.push({
        name: providerName,
        vendor: 'customendpoint',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: VS Code secret input, not a JS template
        apiKey: '${input:chat.lm.secret.subconscious-gateway}',
        apiType: 'messages',
        models: modelIds(env).map((id) => ({
          id,
          name: `Subconscious ${id}`,
          url: `${gatewayUrl}/v1/messages`,
          toolCalling: true,
          vision: modelSupportsVision(id),
          maxInputTokens: context,
          maxOutputTokens: maxTokens,
          thinking: true,
          streaming: true,
          requestHeaders: { 'x-subconscious-client': 'copilot' },
        })),
      });
    }
    if (action === 'status') {
      const hasHook = Object.values(document.hooks || {}).some((entries) =>
        entries.some(
          (entry) =>
            owned(entry.command) ||
            entry.hooks?.some((hook) => owned(hook.command)),
        ),
      );
      log(
        `${id}: ${hasHook ? 'Subconscious hooks installed' : 'no Subconscious hooks'} (${hooksFile})`,
      );
      log(`Model configuration: ${providerFile}`);
      return 0;
    }
    if (installing) {
      await fs.mkdir(path.dirname(script), { recursive: true });
      await fs.copyFile(new URL('./hook.cjs', import.meta.url), script);
      await writeJson(config, { gatewayUrl, apiKey });
    }
    if (installing || (await exists(hooksFile)))
      await writeJson(hooksFile, merged);
    if (installing || (await exists(providerFile)))
      await writeJson(providerFile, providers);
    if (removing) {
      await fs.rm(script, { force: true });
      await fs.rm(config, { force: true });
    }
    await fs.rm(pending, { recursive: true, force: true });
    if (installing)
      log(
        'Restart VS Code, select a Subconscious model, and enter your API key when prompted.',
      );
    log(`${id}: Windows integration ${installing ? 'installed' : 'removed'}.`);
    return 0;
  }
  if (id === 'pi') {
    const dir = env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent');
    const modelsFile = path.join(dir, 'models.json');
    const document = object(await readJson(modelsFile, {}), 'Pi models');
    const providers = object(document.providers ?? {}, 'Pi providers');
    if (action === 'status') {
      log(
        `Pi: ${providers.subconscious ? 'Subconscious provider installed' : 'not installed'} (${modelsFile})`,
      );
      return 0;
    }
    // Keeps requests at the newest 30 images; same files as the shell runbook.
    const imageWindow = path.join(
      dir,
      'extensions',
      'subconscious-image-window',
    );
    // The compaction extension and its config from older versions.
    const legacy = [
      path.join(dir, 'extensions', 'subconscious-compaction.ts'),
      path.join(dir, 'subconscious-windows.json'),
    ];
    if (installing) {
      const inputDefault = (name) =>
        String(
          agent.inputs.find((entry) => entry.name === name)?.default ?? '',
        );
      const contextOption = options['--context-window'];
      const maxTokensOption = options['--max-tokens'];
      const envContext = value(env, 'PI_CONTEXT_WINDOW');
      const envMaxTokens = value(env, 'PI_MAX_TOKENS');
      const context = positiveInteger(
        contextOption || envContext,
        'context-window',
      );
      const maxTokens = positiveInteger(
        maxTokensOption || envMaxTokens,
        'max-tokens',
      );
      const contextOverride =
        Boolean(contextOption) ||
        (Boolean(envContext) &&
          envContext !== inputDefault('PI_CONTEXT_WINDOW'));
      const maxTokensOverride =
        Boolean(maxTokensOption) ||
        (Boolean(envMaxTokens) &&
          envMaxTokens !== inputDefault('PI_MAX_TOKENS'));
      const metadataById = new Map(
        catalogEntriesFromMetadata(env.SUBC_MODEL_METADATA)
          .filter(
            (entry) =>
              entry &&
              typeof entry === 'object' &&
              !Array.isArray(entry) &&
              typeof entry.id === 'string',
          )
          .map((entry) => [entry.id, entry]),
      );
      providers.subconscious = {
        baseUrl: `${gatewayUrl}/v1`,
        api: 'openai-completions',
        apiKey,
        headers: { 'x-subconscious-client': 'pi' },
        models: modelIds(env).map((id) => {
          const entry = metadataById.get(id) ?? {};
          const metadataContext = entry.limits?.context_length;
          const metadataMaxTokens = entry.limits?.max_output_tokens;
          const contextWindow =
            !contextOverride && isPositiveInteger(metadataContext)
              ? metadataContext
              : context;
          const modelMaxTokens =
            !maxTokensOverride && isPositiveInteger(metadataMaxTokens)
              ? metadataMaxTokens
              : maxTokens;
          const cost = piModelCost(entry.cost);
          const reasoning =
            entry.capabilities?.reasoning?.supported === true ||
            entry.reasoning === true;
          const input = piModelInput(entry, id);
          return {
            id,
            contextWindow,
            maxTokens: modelMaxTokens,
            compat: {
              sendSessionAffinityHeaders: true,
              sessionAffinityFormat: 'openai-nosession',
            },
            ...(reasoning ? { reasoning: true } : {}),
            ...(cost ? { cost } : {}),
            ...(input ? { input } : {}),
          };
        }),
      };
      await fs.mkdir(path.dirname(imageWindow), { recursive: true });
      await fs.rm(imageWindow, { recursive: true, force: true });
      await fs.cp(
        new URL('../runbook/image-window', import.meta.url),
        imageWindow,
        { recursive: true },
      );
    } else {
      delete providers.subconscious;
      await fs.rm(imageWindow, { recursive: true, force: true });
    }
    for (const file of legacy) await fs.rm(file, { force: true });
    if (installing || (await exists(modelsFile)))
      await writeJson(modelsFile, { ...document, providers });
    log(`Pi: Windows integration ${installing ? 'installed' : 'removed'}.`);
    return 0;
  }
  if (id === 'claude-code' || id === 'opencode') {
    const dir = path.join(home, id === 'claude-code' ? '.claude' : '.opencode');
    const legacy = path.join(
      dir,
      id === 'claude-code' ? 'subconscious-gateway.env' : 'subconscious.env',
    );
    let present = await exists(legacy);
    if (id === 'opencode') {
      const file = path.join(dir, 'opencode.json');
      const document = object(
        await readJson(file, {}),
        'OpenCode configuration',
      );
      if (document.provider !== undefined)
        object(document.provider, 'OpenCode providers');
      present ||= Boolean(document.provider?.subconscious);
      if (removing && (await exists(file))) {
        if (document.provider) delete document.provider.subconscious;
        if (document.model?.startsWith('subconscious/')) delete document.model;
        await writeJson(file, document);
      }
      if (removing)
        await fs.rm(
          path.join(
            env.XDG_CONFIG_HOME || path.join(home, '.config'),
            'opencode',
            'plugins',
            'subconscious-compaction.ts',
          ),
          { force: true },
        );
    }
    if (removing) await fs.rm(legacy, { force: true });
    log(
      `${id}: ${removing ? 'legacy integration removed' : present ? 'legacy integration exists' : 'launch-only; no legacy integration'}.`,
    );
    return 0;
  }
  throw new Error(`No native Windows setup is available for ${id}`);
}
