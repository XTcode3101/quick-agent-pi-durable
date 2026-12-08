import type { ModelConfig } from "../core/types.ts";

export interface Session {
  slug: string;
  conversationId: string;
  createdAt: number;
}

export type ChangeKind = "agents-md" | "skills" | "mcp" | "hooks" | "tools" | "models";

/** A configured OpenAI-compatible model; at most one is active, and the agent runs on that one. */
export interface StoredModel extends ModelConfig {
  name: string;
  active: boolean;
}

export interface Widget {
  id: string;
  name: string;
  sessions: string[];
  createdAt: number;
}
