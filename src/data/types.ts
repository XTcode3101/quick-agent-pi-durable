import type { ModelConfig } from "../core/types.ts";

export interface Session {
  slug: string;
  conversationId: string;
  createdAt: number;
  /** Set by the owner; null for rooms of earlier versions. */
  title: string | null;
  /** The user who created the room; null for rooms of earlier versions (admin only). */
  ownerId: string | null;
}

/** A person the admin let in. The token is never part of it: the store keeps only its hash. */
export interface User {
  id: string;
  /** Chosen by the user; null until then. */
  name: string | null;
  /** Written by the admin, seen only by the admin. */
  note: string;
  createdAt: number;
}

export interface UserListItem extends User {
  ownedSessions: number;
}

export interface Member {
  userId: string;
  name: string | null;
  isOwner: boolean;
}

/** A room as a list shows it, seen by one user (or by the admin, then `isOwner` is false). */
export interface SessionView {
  slug: string;
  title: string | null;
  ownerId: string | null;
  ownerName: string | null;
  isOwner: boolean;
  memberCount: number;
  createdAt: number;
}

export type ChangeKind = "agents-md" | "skills" | "mcp" | "hooks" | "tools" | "models";

/** A configured OpenAI-compatible model; at most one is active, and the agent runs on that one. */
export interface StoredModel extends ModelConfig {
  name: string;
  active: boolean;
}

/** A pi-durable report, kept for the dashboard's logs. */
export interface ErrorLog {
  id: number;
  at: number;
  kind: string;
  /** The conversation it is about, when the report names one. */
  conversationId: string | null;
  message: string;
}
