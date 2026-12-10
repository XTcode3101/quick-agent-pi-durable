/** Type declarations for chat-core.js (consumed by tests and widget authors). */

export type MessageKind = "user" | "agent" | "system" | "tool";

export interface ChatMessage {
  id: string;
  author: string;
  kind: MessageKind;
  text: string;
  /** Epoch ms; 0 when the server did not give a time. */
  createdAt: number;
  tool?: { name: string; args: unknown; result: unknown; isError: boolean };
  /** True when this id was already delivered and its payload changed (e.g. a tool result arrived): upsert by id. */
  replace?: boolean;
}

export interface LiveTool {
  callId: string;
  name: string;
  args: unknown;
  output?: string;
  status: string;
}

export interface LiveState {
  busy: boolean;
  partial?: string;
  tools: LiveTool[];
}

export interface Presence {
  online: string[];
}

export type ConnectionStatus = "idle" | "connecting" | "open" | "reconnecting" | "closed";

export interface ChatEvents {
  message: ChatMessage;
  live: LiveState;
  presence: Presence;
  error: Error & { status?: number; retryInMs?: number };
  status: { status: ConnectionStatus; retryInMs?: number };
  /** The server could not fill a gap: drop every rendered message; a full snapshot (as `message` events) follows. */
  reset: Record<string, never>;
  /** Someone stopped the running answer; queued messages were withdrawn. Not replayed after a reconnect. */
  aborted: Record<string, never>;
  /** The session was deleted (an event, or a reconnect probe answered 404): the client stopped for good. */
  deleted: Record<string, never>;
}

export interface MessageStatus {
  status: "queued" | "placed" | "done" | "unanswered";
  reason?: string;
  /** Whether the message has a transcript entry. */
  placed: boolean;
}

export interface ChatClient {
  readonly status: ConnectionStatus;
  join(): Promise<void>;
  /** Resolves with the submission's ID once the server accepted the message (`submissionId` is "" for a blank text). */
  send(text: string): Promise<{ submissionId: string }>;
  /** Where an accepted message stands; rejects with the HTTP error (404 for an unknown message). */
  messageStatus(submissionId: string): Promise<MessageStatus>;
  /** Stop the running answer and withdraw queued messages (for everyone in the session). */
  abort(): Promise<void>;
  on<E extends keyof ChatEvents>(event: E, fn: (payload: ChatEvents[E]) => void): () => void;
  close(): void;
}

export interface ChatClientOptions {
  baseUrl: string;
  session: string;
  /** Sent only when given: the server names a user from its token; only the admin may pick a name. */
  name?: string;
  token?: string;
}

/** One own message; the page may add its own fields (its DOM node). The optional fields belong to the outbox. */
export interface OutboxItem {
  text: string;
  submissionId?: string;
  /** Unset while sending or waiting. `refused`: the server said no; `lost`: the request failed, so it may have arrived. */
  state?: "cancelled" | "refused" | "lost";
  checking?: boolean;
  again?: boolean;
}

export interface OutboxOptions {
  /** The caller's own name (from GET /api/me): own messages are recognised by it. */
  name: string;
  /** The message could not be sent; the item stays until dropped. */
  onFailed(item: OutboxItem, err: Error & { status?: number }): void;
  /** A stop withdrew the message before it reached the transcript; the item stays until dropped. */
  onCancelled(item: OutboxItem): void;
}

export interface Outbox {
  /** Add `item` and send it. Never rejects. */
  send(item: OutboxItem): Promise<void>;
  /** Call for every message: removes and returns the waiting item this entry belongs to. */
  settle(msg: ChatMessage): OutboxItem | undefined;
  drop(item: OutboxItem): void;
  /** Forget every item; nothing is reported any more. */
  close(): void;
}

export function createOutbox(client: ChatClient, opts: OutboxOptions): Outbox;
export function createChatClient(opts: ChatClientOptions): ChatClient;
/** True when the message was withdrawn before it reached the transcript (unanswered, no entry). */
export function isWithdrawn(st: Pick<MessageStatus, "status" | "placed"> | undefined): boolean;
export function toMessage(entry: unknown): ChatMessage;
export function baseEntryId(id: unknown): string;
