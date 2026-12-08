import type { AgentConfig } from "../core/types.ts";
import type { ConfigStore } from "./store.ts";

/** The agent's configuration as the store has it now. */
export function loadAgentConfig(store: ConfigStore): AgentConfig {
  const active = store.listModels().find((m) => m.active);
  return {
    instructions: store.getAgentsMd(),
    skills: store.listSkills(),
    mcpServers: store.listMcp(),
    hooks: store.listHooks(),
    codingTools: store.getCodingTools(),
    ...(active === undefined
      ? {}
      : {
          model: {
            baseUrl: active.baseUrl,
            apiKey: active.apiKey,
            modelId: active.modelId,
            contextWindow: active.contextWindow,
            maxTokens: active.maxTokens,
          },
        }),
  };
}
