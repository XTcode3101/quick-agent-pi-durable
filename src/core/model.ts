import { createProvider, type Model, type MutableModels } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { ModelConfig } from "./types.ts";

/** Provider ID under which `AgentConfig.model` is registered. */
export const CUSTOM_PROVIDER = "custom";

/** An OpenAI-compatible base URL without trailing slashes or a pasted `/chat/completions`. Throws unless http(s). */
export function normalizeBaseUrl(url: string): string {
  const trimmed = url.trim();
  const protocol = URL.canParse(trimmed) ? new URL(trimmed).protocol : undefined;
  if (protocol !== "http:" && protocol !== "https:") throw new Error(`Base URL must be an http(s) URL: ${url}`);
  return trimmed.replace(/\/+$/, "").replace(/\/chat\/completions$/, "").replace(/\/+$/, "");
}

/** Sent when a model has no key: pi-ai sends no request without one, and an endpoint that needs none ignores it. */
const NO_KEY = "unused";

/**
 * Keys by base URL and model ID, one map per `models`. It outlives `setModel` calls, so a request prepared before a
 * switch still finds the key of the endpoint it was prepared for.
 */
const keysOf = new WeakMap<MutableModels, Map<string, string>>();
const keyId = (baseUrl: string, modelId: string) => JSON.stringify([baseUrl, modelId]);

/**
 * Make `model` the only model of `CUSTOM_PROVIDER`, or remove that provider when undefined. With `keep`, that model
 * stays registered next to it, so conversations still pointing at it keep working while they move; call again without
 * `keep` to drop it. Each model is sent only its own key, and only at its own base URL, also by a request prepared
 * before this call. An invalid base URL throws and leaves `models` as it was.
 */
export function setModel(models: MutableModels, model: ModelConfig | undefined, keep?: ModelConfig): void {
  const configs = [model, keep].filter((c): c is ModelConfig => c !== undefined);
  const [primary] = configs;
  if (primary === undefined) {
    models.deleteProvider(CUSTOM_PROVIDER);
    return;
  }
  const baseUrl = normalizeBaseUrl(primary.baseUrl);
  const known = keysOf.get(models) ?? new Map<string, string>();
  keysOf.set(models, known);
  const entries = new Map<string, Model<"openai-completions">>();
  const keys = new Map<string, string>();
  for (const c of configs) {
    const modelBaseUrl = normalizeBaseUrl(c.baseUrl);
    keys.set(keyId(modelBaseUrl, c.modelId), c.apiKey || NO_KEY);
    if (entries.has(c.modelId)) continue;
    entries.set(c.modelId, {
      id: c.modelId,
      name: c.modelId,
      api: "openai-completions",
      provider: CUSTOM_PROVIDER,
      baseUrl: modelBaseUrl,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: c.contextWindow ?? 128_000,
      maxTokens: c.maxTokens ?? 16_000,
    });
  }
  models.setProvider(
    createProvider({
      id: CUSTOM_PROVIDER,
      name: CUSTOM_PROVIDER,
      baseUrl,
      // Provider-level auth cannot tell the models apart: it holds no key, and `keyedByModel` supplies each model's own.
      auth: { apiKey: { name: "API key", resolve: async () => ({ auth: { apiKey: NO_KEY } }) } },
      models: [...entries.values()],
      api: keyedByModel(openAICompletionsApi(), known),
    }),
  );
  for (const [id, key] of keys) known.set(id, key);
}

/** Pick each request's key by its model's base URL and ID, so a key never goes to another endpoint. */
function keyedByModel(api: ReturnType<typeof openAICompletionsApi>, keys: ReadonlyMap<string, string>) {
  const withKey = <O extends { apiKey?: string } | undefined>(model: { baseUrl: string; id: string }, options: O): O => {
    const apiKey = keys.get(keyId(model.baseUrl, model.id));
    return (apiKey === undefined ? options : { ...options, apiKey }) as O;
  };
  return {
    ...api,
    stream: (model, context, options) => api.stream(model, context, withKey(model, options)),
    streamSimple: (model, context, options) => api.streamSimple(model, context, withKey(model, options)),
  } as typeof api;
}
