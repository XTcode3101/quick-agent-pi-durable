export interface Skill {
  name: string;
  description: string;
  body: string;
  enabled: boolean;
  /** Environment variables (e.g. API keys) exposed to the agent's bash commands while the skill is enabled. */
  env: Record<string, string>;
  updatedAt: number;
}

export interface McpServer {
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled: boolean;
}

export interface HookModule {
  name: string;
  source: string;
  enabled: boolean;
  updatedAt: number;
}

export interface ModelConfig {
  baseUrl: string;
  apiKey?: string;
  modelId: string;
  contextWindow?: number;
  maxTokens?: number;
}

export const CODING_TOOLS = ["read", "write", "edit", "bash"] as const;
export type CodingToolName = (typeof CODING_TOOLS)[number];

export interface AgentConfig {
  instructions: string;
  skills: Skill[];
  mcpServers: McpServer[];
  hooks: HookModule[];
  codingTools: CodingToolName[];
  model?: ModelConfig;
}
