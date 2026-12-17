/**
 * Resolve the model catalog exposed by an OpenAI-compatible gateway.
 *
 * A key-scoped GET /v1/models is the canonical source: the gateway filters
 * it by the key's model access and describes each model (lifecycle, limits,
 * modalities, capabilities). Older gateways without the canonical catalog
 * answer with a minimal list, which still names the fleet. Launches keep
 * working with the packaged registry when the gateway is offline or returns
 * nothing usable.
 */

import { catalogEntriesFromMetadata } from './model-capabilities.js';
import { proxyAwareFetch } from './network.js';

const MODEL_ID_PATTERN = /^[-A-Za-z0-9._:/+]+$/;
export const DEFAULT_MODEL_FETCH_TIMEOUT_MS = 3000;
export const PUBLIC_MODELS_PATH = '/v1/models';
export const PLATFORM_MODELS_PATH = '/api/v1/models?format=models.dev';
export const PUBLIC_CATALOG_FALLBACK_MESSAGE =
  'Provisioned catalog unavailable; showing the public model list.';

export function isLiveModelSource(source) {
  return source === 'catalog' || source === 'public';
}

export function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

function linkAbortSignal(controller, signal) {
  if (!signal) return () => {};
  if (signal.aborted) {
    controller.abort();
    return () => {};
  }
  const onAbort = () => controller.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

function abortError(message) {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

export function normalizeModelIds(modelIds = [], selectedModel) {
  const models = [];
  const seen = new Set();

  for (const value of modelIds) {
    const model = typeof value === 'string' ? value.trim() : '';
    if (!model || !MODEL_ID_PATTERN.test(model) || seen.has(model)) continue;
    seen.add(model);
    models.push(model);
  }

  const selectedIndex = models.indexOf(selectedModel?.trim());
  if (selectedIndex > 0) {
    models.unshift(models.splice(selectedIndex, 1)[0]);
  }

  return models;
}

/**
 * Rich entry fields from a canonical /v1/models response: lifecycle
 * (status, deprecation_date, replacement), limits, modalities, and
 * capabilities. Minimal legacy responses produce entries that carry only
 * the id; every optional field is absent, never guessed.
 */
export function parseCatalogEntries(data = []) {
  const entries = [];
  for (const model of data) {
    if (model == null || typeof model !== 'object') continue;
    const id = typeof model.id === 'string' ? model.id.trim() : '';
    if (!id || !MODEL_ID_PATTERN.test(id)) continue;
    entries.push({
      id,
      lifecycle: model.lifecycle ?? null,
      limits: model.limits ?? null,
      modalities: model.modalities ?? null,
      capabilities: model.capabilities ?? null,
    });
  }
  return entries;
}

/** True when the response is the canonical catalog, not a minimal list. */
function isCanonicalResponse(data = []) {
  return data.some((model) => model?.schema_version === '1');
}

function gatewayOrigin(baseUrl) {
  if (!baseUrl?.trim()) throw new Error('Gateway URL is not configured');
  return baseUrl.trim().replace(/\/+$/, '');
}

function modelsEndpoint(baseUrl, path) {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${gatewayOrigin(baseUrl)}${normalizedPath}`;
}

async function fetchJsonPayload({
  url,
  apiKey,
  fetchImpl,
  timeoutMs,
  signal,
  label = 'Model discovery',
}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('This Node.js version does not support fetch');
  }

  const headers = {
    Accept: 'application/json',
    'Cache-Control': 'no-cache, no-store',
    Pragma: 'no-cache',
  };
  if (apiKey?.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  timeout.unref?.();
  const unlink = linkAbortSignal(controller, signal);

  try {
    if (signal?.aborted) throw abortError(`${label} was cancelled`);
    const aborted = new Promise((_, reject) => {
      const fail = () => {
        if (signal?.aborted) reject(abortError(`${label} was cancelled`));
        else reject(new Error(`${label} timed out after ${timeoutMs}ms`));
      };
      controller.signal.addEventListener('abort', fail, { once: true });
    });
    const discover = async () => {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers,
        cache: 'no-store',
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`${label} returned HTTP ${response.status}`);
      }

      return response.json();
    };
    return await Promise.race([discover(), aborted]);
  } catch (error) {
    if (signal?.aborted) throw abortError(`${label} was cancelled`);
    if (controller.signal.aborted) {
      throw new Error(`${label} timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    unlink();
    clearTimeout(timeout);
  }
}

async function fetchModelsPayload({
  baseUrl,
  apiKey,
  path,
  fetchImpl,
  timeoutMs,
  signal,
}) {
  const payload = await fetchJsonPayload({
    url: modelsEndpoint(baseUrl, path),
    apiKey,
    fetchImpl,
    timeoutMs,
    signal,
  });
  if (!Array.isArray(payload?.data)) {
    throw new Error('Model discovery returned an invalid response');
  }
  return payload.data;
}

const isObject = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const finiteNumber = (value) =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

function platformModelRecords(payload) {
  const models = payload?.subconscious?.models;
  if (Array.isArray(models)) {
    return models.flatMap((record) =>
      isObject(record) && typeof record.id === 'string'
        ? [[record.id.trim(), record]]
        : [],
    );
  }
  if (!isObject(models)) return [];
  return Object.entries(models)
    .filter(([, record]) => isObject(record))
    .map(([id, record]) => [id.trim(), record]);
}

/**
 * Normalize the platform model feed's per-model fields. Only published values
 * are carried through: missing fields stay null instead of being guessed.
 */
export function parsePlatformCatalogEntries(payload) {
  return platformModelRecords(payload)
    .filter(([id]) => MODEL_ID_PATTERN.test(id))
    .map(([id, record]) => {
      const limits = {};
      const context = finiteNumber(record.limit?.context);
      const output = finiteNumber(record.limit?.output);
      if (context !== undefined) limits.context_length = context;
      if (output !== undefined) limits.max_output_tokens = output;
      const input = record.modalities?.input;
      const modalities =
        Array.isArray(input) && input.every((item) => typeof item === 'string')
          ? { input: [...input] }
          : null;
      const costInput = finiteNumber(record.cost?.input);
      const costOutput = finiteNumber(record.cost?.output);
      const costRead = finiteNumber(record.cost?.cache_read);
      const cost =
        costInput !== undefined &&
        costOutput !== undefined &&
        costRead !== undefined
          ? { input: costInput, output: costOutput, cache_read: costRead }
          : null;
      return {
        id,
        limits: Object.keys(limits).length ? limits : null,
        modalities,
        capabilities:
          typeof record.reasoning === 'boolean'
            ? { reasoning: { supported: record.reasoning } }
            : null,
        cost,
      };
    });
}

/** Fetch and parse the platform's published model metadata feed. */
export async function fetchPlatformModelMetadata({
  platformUrl,
  apiKey,
  fetchImpl = proxyAwareFetch,
  timeoutMs = DEFAULT_MODEL_FETCH_TIMEOUT_MS,
  signal,
}) {
  const origin = platformUrl?.trim().replace(/\/+$/, '');
  if (!origin) throw new Error('Platform URL is not configured');
  const payload = await fetchJsonPayload({
    url: `${origin}${PLATFORM_MODELS_PATH}`,
    apiKey,
    fetchImpl,
    timeoutMs,
    signal,
    label: 'Platform model discovery',
  });
  return parsePlatformCatalogEntries(payload);
}

/**
 * Combine gateway catalog entries with platform metadata. Platform fields win
 * when present; gateway fields fill the gaps. Pricing comes only from the
 * platform feed.
 */
export function mergeCatalogMetadata(
  models,
  entries = [],
  platformEntries = [],
) {
  const gatewayById = new Map(
    entries
      .filter((entry) => isObject(entry))
      .map((entry) => [entry.id, entry]),
  );
  const platformById = new Map(
    platformEntries
      .filter((entry) => isObject(entry))
      .map((entry) => [entry.id, entry]),
  );
  const merged = [];
  for (const id of models) {
    const gatewayEntry = gatewayById.get(id) ?? null;
    const platformEntry = platformById.get(id) ?? null;
    if (!gatewayEntry && !platformEntry) continue;

    const limits = isObject(gatewayEntry?.limits)
      ? { ...gatewayEntry.limits }
      : {};
    if (isObject(platformEntry?.limits))
      Object.assign(limits, platformEntry.limits);

    const modalities = isObject(gatewayEntry?.modalities)
      ? { ...gatewayEntry.modalities }
      : {};
    if (isObject(platformEntry?.modalities))
      Object.assign(modalities, platformEntry.modalities);

    let capabilities = isObject(gatewayEntry?.capabilities)
      ? { ...gatewayEntry.capabilities }
      : null;
    if (isObject(platformEntry?.capabilities?.reasoning)) {
      const reasoning = isObject(capabilities?.reasoning)
        ? { ...capabilities.reasoning }
        : {};
      Object.assign(reasoning, platformEntry.capabilities.reasoning);
      capabilities = { ...(capabilities || {}), reasoning };
    }

    const mergedEntry = {
      id,
      lifecycle: gatewayEntry?.lifecycle ?? null,
      limits: Object.keys(limits).length ? limits : null,
      modalities: Object.keys(modalities).length ? modalities : null,
      capabilities:
        capabilities && Object.keys(capabilities).length ? capabilities : null,
    };
    if (platformEntry?.cost) mergedEntry.cost = platformEntry.cost;
    merged.push(mergedEntry);
  }
  return merged;
}

/**
 * Fetch one models listing. Returns the id list, the parsed catalog
 * entries, and whether the gateway answered with the canonical catalog.
 */
export async function fetchGatewayCatalog({
  baseUrl,
  apiKey,
  path = PUBLIC_MODELS_PATH,
  fetchImpl = proxyAwareFetch,
  timeoutMs = DEFAULT_MODEL_FETCH_TIMEOUT_MS,
  signal,
}) {
  const data = await fetchModelsPayload({
    baseUrl,
    apiKey,
    path,
    fetchImpl,
    timeoutMs,
    signal,
  });
  const entries = parseCatalogEntries(data);
  const models = normalizeModelIds(entries.map((entry) => entry.id));
  if (!models.length)
    throw new Error('Model discovery returned no usable model IDs');
  return { models, entries, canonical: isCanonicalResponse(data) };
}

export async function fetchGatewayModels(args) {
  const { models } = await fetchGatewayCatalog(args);
  return models;
}

function packagedCatalog(selectedModel, fallbackModels, error) {
  return {
    models: normalizeModelIds(
      [selectedModel, ...fallbackModels],
      selectedModel,
    ),
    defaultModels: normalizeModelIds(
      [selectedModel, ...fallbackModels],
      selectedModel,
    ),
    entries: [],
    source: 'packaged',
    error,
  };
}

/**
 * Assemble the catalog views. `models` is everything the caller can invoke,
 * deprecated models included. `defaultModels` drops models the gateway
 * marked deprecated or retired, so new sessions pick a current model while
 * existing configurations that name a deprecated model keep working.
 */
function liveCatalog(models, selectedModel, source, entries = []) {
  const normalized = normalizeModelIds(models, selectedModel);
  const entryById = new Map(entries.map((entry) => [entry.id, entry]));
  const defaults = normalized.filter((id) => {
    const status = entryById.get(id)?.lifecycle?.status;
    return status !== 'deprecated' && status !== 'retired';
  });
  return {
    models: normalized,
    defaultModels: defaults.length ? defaults : normalized,
    entries,
    source,
    error: null,
  };
}

export async function resolveModelCatalog({
  baseUrl,
  apiKey,
  selectedModel,
  fallbackModels = [],
  pinnedModels,
  fetchImpl = proxyAwareFetch,
  timeoutMs = DEFAULT_MODEL_FETCH_TIMEOUT_MS,
  signal,
}) {
  // The pinned path serves a caller that names its catalog (a benchmark run,
  // a CI job) and, in practice, a subc launched from inside a subc-launched
  // agent, which exports SUBCONSCIOUS_MODELS. Pinning fixes the ids, not
  // their descriptions: metadata inherited from the parent launch keeps
  // per-model limits and modalities correct, and without it the pinned ids
  // fall back to the packaged registry.
  const pinned = pinnedModels?.split(/\r?\n/).filter((id) => id.trim());
  if (pinned?.length) {
    return {
      models: normalizeModelIds(pinned, selectedModel),
      defaultModels: normalizeModelIds(pinned, selectedModel),
      entries: catalogEntriesFromMetadata(process.env.SUBC_MODEL_METADATA),
      source: 'pinned',
      error: null,
    };
  }

  const key = apiKey?.trim() || '';

  if (key) {
    let catalogError;
    try {
      // The canonical catalog is key-scoped and access-filtered by the
      // gateway, so no second request is needed when it answers.
      const discovered = await fetchGatewayCatalog({
        baseUrl,
        apiKey: key,
        path: PUBLIC_MODELS_PATH,
        fetchImpl,
        timeoutMs,
        signal,
      });
      // An older gateway answers /v1/models with a minimal public list;
      // those ids still name the fleet, so use them rather than the
      // packaged registry.
      return discovered.canonical
        ? liveCatalog(
            discovered.models,
            selectedModel,
            'catalog',
            discovered.entries,
          )
        : liveCatalog(discovered.models, selectedModel, 'public');
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error;
      catalogError = error;
    }

    try {
      const discovered = await fetchGatewayCatalog({
        baseUrl,
        fetchImpl,
        timeoutMs,
        signal,
      });
      return liveCatalog(discovered.models, selectedModel, 'public');
    } catch (publicError) {
      if (isAbortError(publicError) || signal?.aborted) throw publicError;
      return packagedCatalog(
        selectedModel,
        fallbackModels,
        catalogError ?? publicError,
      );
    }
  }

  try {
    const discovered = await fetchGatewayCatalog({
      baseUrl,
      fetchImpl,
      timeoutMs,
      signal,
    });
    return liveCatalog(discovered.models, selectedModel, 'public');
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) throw error;
    return packagedCatalog(selectedModel, fallbackModels, error);
  }
}
