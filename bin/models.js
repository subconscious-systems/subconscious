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

/**
 * The request never got a usable answer from the gateway: a connection
 * failure or a timeout. Repeating the same request without a key would
 * only pay a second timeout, so callers skip the public retry. The mark is
 * a plain flag, not `code`: error messages shown to people append `code`.
 */
function unreachableCatalogError(message, cause) {
  const error = new Error(message);
  error.unreachable = true;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function isUnreachableCatalogError(error) {
  return error?.unreachable === true;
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

async function fetchModelsPayload({
  baseUrl,
  apiKey,
  path,
  fetchImpl,
  timeoutMs,
  signal,
}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('This Node.js version does not support fetch');
  }

  const endpoint = modelsEndpoint(baseUrl, path);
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
    if (signal?.aborted) throw abortError('Model discovery was cancelled');
    const aborted = new Promise((_, reject) => {
      const fail = () => {
        if (signal?.aborted)
          reject(abortError('Model discovery was cancelled'));
        else
          reject(new Error(`Model discovery timed out after ${timeoutMs}ms`));
      };
      controller.signal.addEventListener('abort', fail, { once: true });
    });
    const discover = async () => {
      let response;
      try {
        response = await fetchImpl(endpoint, {
          method: 'GET',
          headers,
          cache: 'no-store',
          signal: controller.signal,
        });
      } catch (error) {
        if (signal?.aborted) throw abortError('Model discovery was cancelled');
        if (controller.signal.aborted) {
          throw unreachableCatalogError(
            `Model discovery timed out after ${timeoutMs}ms`,
          );
        }
        throw unreachableCatalogError(
          error?.message || 'Model discovery request failed',
          error,
        );
      }

      if (!response.ok) {
        throw new Error(`Model discovery returned HTTP ${response.status}`);
      }

      const payload = await response.json();
      if (!Array.isArray(payload?.data)) {
        throw new Error('Model discovery returned an invalid response');
      }

      return payload.data;
    };
    return await Promise.race([discover(), aborted]);
  } catch (error) {
    if (signal?.aborted) throw abortError('Model discovery was cancelled');
    if (controller.signal.aborted) {
      throw unreachableCatalogError(
        `Model discovery timed out after ${timeoutMs}ms`,
      );
    }
    throw error;
  } finally {
    unlink();
    clearTimeout(timeout);
  }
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

/**
 * Descriptions (limits, modalities) for a pinned catalog that inherited
 * none. The pinned ids stay as given. Compaction windows follow each
 * model's listed context_length, so a caller that pins the catalog still
 * needs them. Any failure leaves the entries empty: the launch then uses
 * the safe fallback window.
 */
async function describePinnedModels({
  baseUrl,
  apiKey,
  fetchImpl,
  timeoutMs,
  signal,
}) {
  try {
    const discovered = await fetchGatewayCatalog({
      baseUrl,
      apiKey,
      fetchImpl,
      timeoutMs,
      signal,
    });
    return discovered.canonical ? discovered.entries : [];
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) throw error;
    return [];
  }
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
  const key = apiKey?.trim() || '';
  if (pinned?.length) {
    const inherited = catalogEntriesFromMetadata(
      process.env.SUBC_MODEL_METADATA,
    );
    return {
      models: normalizeModelIds(pinned, selectedModel),
      defaultModels: normalizeModelIds(pinned, selectedModel),
      entries: inherited.length
        ? inherited
        : await describePinnedModels({
            baseUrl,
            apiKey: key,
            fetchImpl,
            timeoutMs,
            signal,
          }),
      source: 'pinned',
      error: null,
    };
  }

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
      if (isUnreachableCatalogError(error)) {
        return packagedCatalog(selectedModel, fallbackModels, error);
      }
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
