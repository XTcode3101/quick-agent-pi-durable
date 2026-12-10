import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { assertSkillName } from "../core/skills/parse.ts";
import { CODING_TOOLS, type CodingToolName, type HookModule, type McpServer, type Skill } from "../core/types.ts";
import { hashToken, nameKey, newUserId, newUserToken } from "./ids.ts";
import type { ChangeKind, Member, Session, SessionView, StoredModel, User, UserListItem, Widget } from "./types.ts";

type Row = Record<string, unknown>;

export class ConfigStore {
  private listeners = new Set<(kind: ChangeKind) => void>();
  private lastTs = 0;

  private constructor(private db: Database.Database) {
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.exec(`
      CREATE TABLE IF NOT EXISTS agents_md (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT);
      CREATE TABLE IF NOT EXISTS skills (
        name TEXT PRIMARY KEY, description TEXT NOT NULL, body TEXT NOT NULL,
        enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL, env TEXT NOT NULL DEFAULT '{}');
      CREATE TABLE IF NOT EXISTS mcp_servers (
        name TEXT PRIMARY KEY, transport TEXT NOT NULL, command TEXT,
        args TEXT, env TEXT, url TEXT, headers TEXT, enabled INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS hooks (
        name TEXT PRIMARY KEY, source TEXT NOT NULL,
        enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS coding_tools (id INTEGER PRIMARY KEY CHECK(id=1), names TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (
        slug TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS models (
        name TEXT PRIMARY KEY, base_url TEXT NOT NULL, api_key TEXT, model_id TEXT NOT NULL,
        context_window INTEGER, max_tokens INTEGER, active INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS widgets (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS deleted_sessions (
        conversation_id TEXT PRIMARY KEY, slug TEXT NOT NULL, deleted_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS widget_sessions (
        widget_id TEXT NOT NULL REFERENCES widgets(id) ON DELETE CASCADE, slug TEXT NOT NULL,
        PRIMARY KEY (widget_id, slug));
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, name TEXT, name_key TEXT UNIQUE,
        note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS session_members (
        slug TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        added_at INTEGER NOT NULL, PRIMARY KEY (slug, user_id));
    `);
    const addColumn = (table: string, column: string, type: string) => {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    };
    addColumn("skills", "env", "TEXT NOT NULL DEFAULT '{}'");
    addColumn("models", "updated_at", "INTEGER NOT NULL DEFAULT 0");
    addColumn("sessions", "title", "TEXT");
    addColumn("sessions", "owner_id", "TEXT");
  }

  static open(path: string): ConfigStore {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    return new ConfigStore(new Database(path));
  }

  close(): void {
    this.db.close();
  }

  onChange(listener: (kind: ChangeKind) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(kind: ChangeKind): void {
    for (const l of [...this.listeners]) l(kind);
  }

  /** Strictly increasing timestamp (ms), also above any value already stored. */
  private nextTs(table: "skills" | "hooks" | "models"): number {
    const row = this.db.prepare(`SELECT MAX(updated_at) AS m FROM ${table}`).get() as { m: number | null };
    const ts = Math.max(Date.now(), this.lastTs + 1, (row.m ?? 0) + 1);
    this.lastTs = ts;
    return ts;
  }

  // agents.md
  getAgentsMd(): string {
    const r = this.db.prepare("SELECT body FROM agents_md WHERE id=1").get() as { body: string } | undefined;
    return r?.body ?? "";
  }

  setAgentsMd(md: string): void {
    this.db
      .prepare("INSERT INTO agents_md(id, body) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body")
      .run(md);
    this.emit("agents-md");
  }

  // skills
  private toSkill(r: Row): Skill {
    return {
      name: r.name as string,
      description: r.description as string,
      body: r.body as string,
      enabled: r.enabled === 1,
      env: JSON.parse((r.env as string | null) ?? "{}") as Record<string, string>,
      updatedAt: r.updated_at as number,
    };
  }

  listSkills(): Skill[] {
    return (this.db.prepare("SELECT * FROM skills ORDER BY name").all() as Row[]).map((r) => this.toSkill(r));
  }

  getSkill(name: string): Skill | undefined {
    const r = this.db.prepare("SELECT * FROM skills WHERE name=?").get(name) as Row | undefined;
    return r && this.toSkill(r);
  }

  upsertSkill(s: Omit<Skill, "updatedAt" | "env"> & { env?: Record<string, string> }): Skill {
    assertSkillName(s.name);
    const env = s.env ?? {};
    const ts = this.nextTs("skills");
    this.db
      .prepare(
        `INSERT INTO skills(name, description, body, enabled, updated_at, env) VALUES(?,?,?,?,?,?)
         ON CONFLICT(name) DO UPDATE SET description=excluded.description, body=excluded.body,
           enabled=excluded.enabled, updated_at=excluded.updated_at, env=excluded.env`,
      )
      .run(s.name, s.description, s.body, s.enabled ? 1 : 0, ts, JSON.stringify(env));
    this.emit("skills");
    return { ...s, env, updatedAt: ts };
  }

  deleteSkill(name: string): void {
    this.db.prepare("DELETE FROM skills WHERE name=?").run(name);
    this.emit("skills");
  }

  // mcp
  private toMcp(r: Row): McpServer {
    const m: McpServer = {
      name: r.name as string,
      transport: r.transport as "stdio" | "http",
      enabled: r.enabled === 1,
    };
    if (r.command != null) m.command = r.command as string;
    if (r.args != null) m.args = JSON.parse(r.args as string);
    if (r.env != null) m.env = JSON.parse(r.env as string);
    if (r.url != null) m.url = r.url as string;
    if (r.headers != null) m.headers = JSON.parse(r.headers as string);
    return m;
  }

  listMcp(): McpServer[] {
    return (this.db.prepare("SELECT * FROM mcp_servers ORDER BY name").all() as Row[]).map((r) => this.toMcp(r));
  }

  upsertMcp(m: McpServer): void {
    const j = (v: unknown) => (v === undefined ? null : JSON.stringify(v));
    this.db
      .prepare(
        `INSERT INTO mcp_servers(name, transport, command, args, env, url, headers, enabled)
         VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(name) DO UPDATE SET transport=excluded.transport, command=excluded.command,
           args=excluded.args, env=excluded.env, url=excluded.url, headers=excluded.headers,
           enabled=excluded.enabled`,
      )
      .run(m.name, m.transport, m.command ?? null, j(m.args), j(m.env), m.url ?? null, j(m.headers), m.enabled ? 1 : 0);
    this.emit("mcp");
  }

  deleteMcp(name: string): void {
    this.db.prepare("DELETE FROM mcp_servers WHERE name=?").run(name);
    this.emit("mcp");
  }

  // hooks
  private toHook(r: Row): HookModule {
    return {
      name: r.name as string,
      source: r.source as string,
      enabled: r.enabled === 1,
      updatedAt: r.updated_at as number,
    };
  }

  listHooks(): HookModule[] {
    return (this.db.prepare("SELECT * FROM hooks ORDER BY name").all() as Row[]).map((r) => this.toHook(r));
  }

  getHook(name: string): HookModule | undefined {
    const r = this.db.prepare("SELECT * FROM hooks WHERE name=?").get(name) as Row | undefined;
    return r && this.toHook(r);
  }

  /**
   * Reserve the next hook version, so a caller can write and import `<name>-<version>.ts` before `upsertHook(h, version)`.
   * Later reservations and upserts get larger values.
   */
  reserveHookVersion(): number {
    return this.nextTs("hooks");
  }

  /** `updatedAt` defaults to a fresh version; pass one from `reserveHookVersion()` to keep a pre-loaded file's name. */
  upsertHook(h: Omit<HookModule, "updatedAt">, updatedAt?: number): HookModule {
    // The name becomes a file name (data/hooks/<name>-<updatedAt>.ts): no path separators or dots.
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(h.name)) throw new Error(`Invalid hook name: ${JSON.stringify(h.name)}`);
    const ts = updatedAt ?? this.nextTs("hooks");
    this.lastTs = Math.max(this.lastTs, ts);
    this.db
      .prepare(
        `INSERT INTO hooks(name, source, enabled, updated_at) VALUES(?,?,?,?)
         ON CONFLICT(name) DO UPDATE SET source=excluded.source, enabled=excluded.enabled,
           updated_at=excluded.updated_at`,
      )
      .run(h.name, h.source, h.enabled ? 1 : 0, ts);
    this.emit("hooks");
    return { ...h, updatedAt: ts };
  }

  deleteHook(name: string): void {
    this.db.prepare("DELETE FROM hooks WHERE name=?").run(name);
    this.emit("hooks");
  }

  // models
  private toModel(r: Row): StoredModel {
    const m: StoredModel = {
      name: r.name as string,
      baseUrl: r.base_url as string,
      modelId: r.model_id as string,
      active: r.active === 1,
    };
    if (r.api_key != null) m.apiKey = r.api_key as string;
    if (r.context_window != null) m.contextWindow = r.context_window as number;
    if (r.max_tokens != null) m.maxTokens = r.max_tokens as number;
    return m;
  }

  listModels(): StoredModel[] {
    return (this.db.prepare("SELECT * FROM models ORDER BY name").all() as Row[]).map((r) => this.toModel(r));
  }

  getModel(name: string): StoredModel | undefined {
    const r = this.db.prepare("SELECT * FROM models WHERE name=?").get(name) as Row | undefined;
    return r && this.toModel(r);
  }

  /** Adds or replaces `m`, keeping its active flag. The first model stored becomes the active one. */
  upsertModel(m: Omit<StoredModel, "active">): void {
    const first = this.db.prepare("SELECT COUNT(*) AS n FROM models").get() as { n: number };
    this.db
      .prepare(
        `INSERT INTO models(name, base_url, api_key, model_id, context_window, max_tokens, active, updated_at)
         VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(name) DO UPDATE SET base_url=excluded.base_url, api_key=excluded.api_key,
           model_id=excluded.model_id, context_window=excluded.context_window, max_tokens=excluded.max_tokens,
           updated_at=excluded.updated_at`,
      )
      .run(m.name, m.baseUrl, m.apiKey ?? null, m.modelId, m.contextWindow ?? null, m.maxTokens ?? null, first.n === 0 ? 1 : 0, this.nextTs("models"));
    this.emit("models");
  }

  /** Make `name` the only active model. Returns false, changing nothing, when there is no such model. */
  activateModel(name: string): boolean {
    const found = this.db.transaction(() => {
      if (this.getModel(name) === undefined) return false;
      this.db.prepare("UPDATE models SET active = (name = ?)").run(name);
      return true;
    })();
    if (found) this.emit("models");
    return found;
  }

  /** Delete `name`; when it was active, the most recently saved one left becomes active. Returns false when there is no such model. */
  deleteModel(name: string): boolean {
    const deleted = this.db.transaction(() => {
      const model = this.getModel(name);
      if (model === undefined) return false;
      this.db.prepare("DELETE FROM models WHERE name=?").run(name);
      if (model.active) {
        this.db.prepare("UPDATE models SET active=1 WHERE name=(SELECT name FROM models ORDER BY updated_at DESC, name LIMIT 1)").run();
      }
      return true;
    })();
    if (deleted) this.emit("models");
    return deleted;
  }

  // coding tools
  /** The enabled coding tools, in CODING_TOOLS order; all of them until a list is saved. Unknown stored names are ignored. */
  getCodingTools(): CodingToolName[] {
    const r = this.db.prepare("SELECT names FROM coding_tools WHERE id=1").get() as { names: string } | undefined;
    if (r === undefined) return [...CODING_TOOLS];
    const stored = JSON.parse(r.names) as unknown[];
    return CODING_TOOLS.filter((n) => stored.includes(n));
  }

  setCodingTools(names: readonly CodingToolName[]): void {
    const json = JSON.stringify(CODING_TOOLS.filter((n) => names.includes(n)));
    this.db
      .prepare("INSERT INTO coding_tools(id, names) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET names=excluded.names")
      .run(json);
    this.emit("tools");
  }

  // sessions
  private toSession(r: Row): Session {
    return {
      slug: r.slug as string,
      conversationId: r.conversation_id as string,
      createdAt: r.created_at as number,
      title: (r.title as string | null) ?? null,
      ownerId: (r.owner_id as string | null) ?? null,
    };
  }

  getSession(slug: string): Session | undefined {
    const r = this.db.prepare("SELECT * FROM sessions WHERE slug=?").get(slug) as Row | undefined;
    return r && this.toSession(r);
  }

  createSession(slug: string, conversationId: string): void {
    this.db
      .prepare("INSERT INTO sessions(slug, conversation_id, created_at) VALUES(?,?,?)")
      .run(slug, conversationId, Date.now());
  }

  listSessions(): Session[] {
    return (this.db.prepare("SELECT * FROM sessions ORDER BY created_at, slug").all() as Row[]).map((r) =>
      this.toSession(r),
    );
  }

  /** Remove the session and every widget link to it at once; the session as it was, or undefined when missing. */
  removeSession(slug: string): Session | undefined {
    return this.db.transaction(() => {
      const found = this.getSession(slug);
      if (found === undefined) return undefined;
      this.db.prepare("DELETE FROM widget_sessions WHERE slug=?").run(slug);
      this.db.prepare("DELETE FROM session_members WHERE slug=?").run(slug);
      this.db.prepare("DELETE FROM sessions WHERE slug=?").run(slug);
      this.db
        .prepare("INSERT OR REPLACE INTO deleted_sessions(conversation_id, slug, deleted_at) VALUES(?,?,?)")
        .run(found.conversationId, slug, Date.now());
      return found;
    })();
  }

  /** Sessions that were deleted, oldest first; their conversations stay in the agent's storage until purged. */
  listDeletedSessions(): { slug: string; conversationId: string; deletedAt: number }[] {
    return (this.db.prepare("SELECT * FROM deleted_sessions ORDER BY deleted_at, conversation_id").all() as Row[]).map((r) => ({
      slug: r.slug as string,
      conversationId: r.conversation_id as string,
      deletedAt: r.deleted_at as number,
    }));
  }

  // users
  private toUser(r: Row): User {
    return { id: r.id as string, name: (r.name as string | null) ?? null, note: r.note as string, createdAt: r.created_at as number };
  }

  /** A new user and its token, which is returned only here: the store keeps its hash. */
  createUser(note: string): { user: User; token: string } {
    const token = newUserToken();
    for (;;) {
      const id = newUserId();
      const done = this.db
        .prepare("INSERT OR IGNORE INTO users(id, token_hash, note, created_at) VALUES(?,?,?,?)")
        .run(id, hashToken(token), note, Date.now());
      if (done.changes > 0) return { user: this.getUser(id) as User, token };
    }
  }

  getUser(id: string): User | undefined {
    const r = this.db.prepare("SELECT * FROM users WHERE id=?").get(id) as Row | undefined;
    return r && this.toUser(r);
  }

  findUserByToken(token: string): User | undefined {
    const r = this.db.prepare("SELECT * FROM users WHERE token_hash=?").get(hashToken(token)) as Row | undefined;
    return r && this.toUser(r);
  }

  listUsers(): UserListItem[] {
    const rows = this.db
      .prepare(
        "SELECT u.*, (SELECT COUNT(*) FROM sessions s WHERE s.owner_id = u.id) AS owned FROM users u ORDER BY u.created_at, u.id",
      )
      .all() as Row[];
    return rows.map((r) => ({ ...this.toUser(r), ownedSessions: r.owned as number }));
  }

  setUserNote(id: string, note: string): User | undefined {
    this.db.prepare("UPDATE users SET note=? WHERE id=?").run(note, id);
    return this.getUser(id);
  }

  /** Names are unique by `nameKey`; the user's own current name does not count against it. */
  setUserName(id: string, name: string): "ok" | "taken" | "missing" {
    if (this.getUser(id) === undefined) return "missing";
    const key = nameKey(name);
    const other = this.db.prepare("SELECT id FROM users WHERE name_key=? AND id<>?").get(key, id);
    if (other !== undefined) return "taken";
    this.db.prepare("UPDATE users SET name=?, name_key=? WHERE id=?").run(name.trim(), key, id);
    return "ok";
  }

  /** A new token for `id`; the old one stops working at once. */
  rotateUserToken(id: string): string | undefined {
    const token = newUserToken();
    const done = this.db.prepare("UPDATE users SET token_hash=? WHERE id=?").run(hashToken(token), id);
    return done.changes > 0 ? token : undefined;
  }

  /** Delete the user, the rooms it owns (as `removeSession` does) and its memberships, at once. The removed rooms, or undefined. */
  deleteUser(id: string): Session[] | undefined {
    return this.db.transaction(() => {
      if (this.getUser(id) === undefined) return undefined;
      const owned = (this.db.prepare("SELECT slug FROM sessions WHERE owner_id=? ORDER BY created_at, slug").all(id) as Row[]).map(
        (r) => r.slug as string,
      );
      const removed = owned.map((slug) => this.removeSession(slug)).filter((s): s is Session => s !== undefined);
      this.db.prepare("DELETE FROM session_members WHERE user_id=?").run(id);
      this.db.prepare("DELETE FROM users WHERE id=?").run(id);
      return removed;
    })();
  }

  // rooms with members
  /** A room owned by `ownerId`, who is also its first member. */
  createOwnedSession(slug: string, conversationId: string, ownerId: string, title: string): Session {
    const now = Date.now();
    this.db.transaction(() => {
      this.db
        .prepare("INSERT INTO sessions(slug, conversation_id, created_at, title, owner_id) VALUES(?,?,?,?,?)")
        .run(slug, conversationId, now, title, ownerId);
      this.db.prepare("INSERT INTO session_members(slug, user_id, added_at) VALUES(?,?,?)").run(slug, ownerId, now);
    })();
    return this.getSession(slug) as Session;
  }

  setSessionTitle(slug: string, title: string): boolean {
    return this.db.prepare("UPDATE sessions SET title=? WHERE slug=?").run(title, slug).changes > 0;
  }

  isMember(slug: string, userId: string): boolean {
    return this.db.prepare("SELECT 1 FROM session_members WHERE slug=? AND user_id=?").get(slug, userId) !== undefined;
  }

  private static readonly VIEW_SQL = `
    SELECT s.slug, s.title, s.owner_id, s.created_at, o.name AS owner_name,
      (SELECT COUNT(*) FROM session_members m WHERE m.slug = s.slug) AS member_count
    FROM sessions s LEFT JOIN users o ON o.id = s.owner_id`;

  private toView(r: Row, viewer: string | undefined): SessionView {
    const ownerId = (r.owner_id as string | null) ?? null;
    return {
      slug: r.slug as string,
      title: (r.title as string | null) ?? null,
      ownerId,
      ownerName: (r.owner_name as string | null) ?? null,
      isOwner: viewer !== undefined && ownerId === viewer,
      memberCount: r.member_count as number,
      createdAt: r.created_at as number,
    };
  }

  /** The rooms `userId` is a member of, newest first. */
  listSessionsFor(userId: string): SessionView[] {
    const rows = this.db
      .prepare(`${ConfigStore.VIEW_SQL} WHERE s.slug IN (SELECT slug FROM session_members WHERE user_id=?) ORDER BY s.created_at DESC, s.slug`)
      .all(userId) as Row[];
    return rows.map((r) => this.toView(r, userId));
  }

  /** Every room, for the admin, newest first. */
  listSessionViews(): SessionView[] {
    const rows = this.db.prepare(`${ConfigStore.VIEW_SQL} ORDER BY s.created_at DESC, s.slug`).all() as Row[];
    return rows.map((r) => this.toView(r, undefined));
  }

  /** The owner first, then the others in the order they were added. */
  listMembers(slug: string): Member[] {
    const rows = this.db
      .prepare(
        `SELECT m.user_id, u.name, (s.owner_id = m.user_id) AS is_owner FROM session_members m
         JOIN users u ON u.id = m.user_id JOIN sessions s ON s.slug = m.slug
         WHERE m.slug=? ORDER BY is_owner DESC, m.added_at, m.rowid`,
      )
      .all(slug) as Row[];
    return rows.map((r) => ({ userId: r.user_id as string, name: (r.name as string | null) ?? null, isOwner: r.is_owner === 1 }));
  }

  /** False when `userId` already was a member. */
  addMember(slug: string, userId: string): boolean {
    return (
      this.db.prepare("INSERT OR IGNORE INTO session_members(slug, user_id, added_at) VALUES(?,?,?)").run(slug, userId, Date.now())
        .changes > 0
    );
  }

  removeMember(slug: string, userId: string): boolean {
    return this.db.prepare("DELETE FROM session_members WHERE slug=? AND user_id=?").run(slug, userId).changes > 0;
  }

  // widgets
  private toWidget(r: Row): Widget {
    const sessions = this.db
      .prepare("SELECT slug FROM widget_sessions WHERE widget_id=? ORDER BY rowid")
      .all(r.id) as { slug: string }[];
    return { id: r.id as string, name: r.name as string, sessions: sessions.map((x) => x.slug), createdAt: r.created_at as number };
  }

  getWidget(id: string): Widget | undefined {
    const r = this.db.prepare("SELECT * FROM widgets WHERE id=?").get(id) as Row | undefined;
    return r && this.toWidget(r);
  }

  listWidgets(): Widget[] {
    return (this.db.prepare("SELECT * FROM widgets ORDER BY created_at, id").all() as Row[]).map((r) => this.toWidget(r));
  }

  /**
   * Create a widget limited to `sessions` (duplicates collapse). `newSessions` maps each slug to the conversation of a
   * session that may not exist yet; those are created in the same transaction. Every other slug must exist.
   */
  createWidget(name: string, sessions: string[], newSessions: ReadonlyMap<string, string> = new Map()): Widget {
    const id = `w_${randomBytes(16).toString("base64url")}`;
    this.db.transaction(() => {
      this.db.prepare("INSERT INTO widgets(id, name, created_at) VALUES(?,?,?)").run(id, name, Date.now());
      this.linkSessions(id, sessions, newSessions);
    })();
    return this.getWidget(id) as Widget;
  }

  /** Replace the sessions of widget `id` (same rules as `createWidget`). Undefined, changing nothing, when there is no such widget. */
  setWidgetSessions(id: string, sessions: string[], newSessions: ReadonlyMap<string, string> = new Map()): Widget | undefined {
    if (this.getWidget(id) === undefined) return undefined;
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM widget_sessions WHERE widget_id=?").run(id);
      this.linkSessions(id, sessions, newSessions);
    })();
    return this.getWidget(id);
  }

  private linkSessions(id: string, sessions: string[], newSessions: ReadonlyMap<string, string>): void {
    const link = this.db.prepare("INSERT INTO widget_sessions(widget_id, slug) VALUES(?,?)");
    for (const slug of new Set(sessions)) {
      if (this.getSession(slug) === undefined) {
        const conversationId = newSessions.get(slug);
        if (conversationId === undefined) throw new Error(`unknown session: ${slug}`);
        this.createSession(slug, conversationId);
      }
      link.run(id, slug);
    }
  }

  /** True if the widget existed. */
  deleteWidget(id: string): boolean {
    return this.db.prepare("DELETE FROM widgets WHERE id=?").run(id).changes > 0;
  }
}
