import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import Database from "better-sqlite3";

export interface PurgeOptions {
  dataDir: string;
  /** Copy both databases to `<dataDir>/backups/<yyyyMMdd-HHmmss>/` first. Default true. */
  backup?: boolean;
  /** Check and count only. */
  dryRun?: boolean;
  now?: () => number;
}

export interface PurgeResult {
  /** Names of the deleted sessions handled; empty when there was nothing to do. */
  sessions: string[];
  /** Conversations erased, owned ones included. */
  conversations: number;
  entries: number;
  /** Size of `session.sqlite`. */
  bytesBefore: number;
  bytesAfter: number;
  backupDir?: string;
}

/** Why nothing was purged, or what went wrong afterwards; the message is for the user. */
export class PurgeError extends Error {
  override name = "PurgeError";
}

/** What `node:sqlite` and `better-sqlite3` have in common. */
interface Db {
  exec(sql: string): unknown;
  prepare(sql: string): {
    get(...params: string[]): unknown;
    all(...params: string[]): unknown[];
    run(...params: string[]): unknown;
  };
  close(): unknown;
}

type DeletedSession = { conversation_id: string; slug: string };

const SCHEMA_VERSION = 3;
/** pi-durable's `ROOT_CONVERSATION_ID`; importing it would load the whole library for one number. */
const ROOT_CONVERSATION_ID = 1;
/** `session.sqlite` as pi-durable 1.8.0 creates it. Written out, so that an upgrade of the library is noticed here. */
const LAYOUT: Record<string, string[]> = {
  durable_schema: ["singleton INTEGER", "version INTEGER"],
  durable_metadata: ["singleton INTEGER", "next_id TEXT", "next_seq INTEGER"],
  record_ids: ["id INTEGER", "record_type TEXT"],
  conversations: ["id INTEGER", "owner_conversation_id INTEGER", "owner_task_id INTEGER", "record TEXT"],
  entries: ["id INTEGER", "conversation_id INTEGER", "head INTEGER", "commit_seq INTEGER", "record TEXT"],
  tasks: [
    "id INTEGER",
    "conversation_id INTEGER",
    "kind TEXT",
    "status TEXT",
    "abort_requested INTEGER",
    "background INTEGER",
    "record TEXT",
  ],
  submissions: ["id INTEGER", "conversation_id INTEGER", "request_id TEXT", "status TEXT", "record TEXT"],
  documents: [
    "id INTEGER",
    "kind TEXT",
    "family INTEGER",
    "key_value TEXT",
    "scope_kind TEXT",
    "owner_id INTEGER",
    "created_at INTEGER",
    "retired_at INTEGER",
    "record TEXT",
  ],
  document_revisions: ["document_id INTEGER", "seq INTEGER", "kind TEXT", "version INTEGER", "content TEXT"],
};

/** A JSON array of IDs, bound as one parameter, as a set. */
const IDS = "(SELECT value FROM json_each(?))";

/**
 * Erase the conversations of the sessions listed in `deleted_sessions` from `session.sqlite`, and shrink it. The server
 * must be stopped. Every check comes before the first write.
 */
export function purgeChats(opts: PurgeOptions): PurgeResult {
  const sessionPath = join(opts.dataDir, "session.sqlite");
  const configPath = join(opts.dataDir, "config.sqlite");
  const bytesBefore = sizeOf(sessionPath) + sizeOf(`${sessionPath}-wal`);
  const nothing: PurgeResult = { sessions: [], conversations: 0, entries: 0, bytesBefore, bytesAfter: bytesBefore };
  if (!existsSync(configPath) || peekDeleted(configPath).length === 0) return nothing;
  // The list stays: it is the only record of what to erase if the file comes back.
  if (!existsSync(sessionPath)) throw new PurgeError(`Không tìm thấy ${sessionPath}, trong khi có session đã xóa cần dọn.`);

  const open: Db[] = [];
  try {
    // Each file through the library the server uses for it.
    const config = lock(new Database(configPath, { fileMustExist: true, timeout: 500 }), open);
    const session = lock(new DatabaseSync(sessionPath, { timeout: 500 }), open);

    checkLayout(session);
    const deleted = listDeleted(config);
    const doomed = plan(session, config, deleted);
    const result: PurgeResult = {
      ...nothing,
      sessions: deleted.map((d) => d.slug),
      conversations: count(session, "conversations", "id", doomed),
      entries: count(session, "entries", "conversation_id", doomed),
    };
    if (opts.dryRun) return result;
    if (opts.backup !== false) {
      result.backupDir = join(opts.dataDir, "backups", stamp((opts.now ?? Date.now)()));
      backup(result.backupDir, { "session.sqlite": session, "config.sqlite": config });
    }

    const saved = result.backupDir === undefined ? "" : ` Bản sao lưu: ${result.backupDir}`;
    try {
      for (const db of open) {
        setJournal(db, "delete");
        // Zero what is deleted here, and keep no copy in the rollback journal. Remains of rows that pi-durable replaced
        // earlier are not covered: only VACUUM removes those.
        db.exec("PRAGMA secure_delete = ON; PRAGMA journal_size_limit = 0");
      }
      erase(session, doomed);
    } catch (e) {
      throw new PurgeError(`Không xóa được: ${messageOf(e)}. Chưa xóa gì.${saved}`, { cause: e });
    }

    // The list is emptied last: until the file is clean, another run must find the sessions and vacuum again.
    try {
      session.exec("VACUUM");
      const { integrity_check: integrity } = session.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
      if (integrity !== "ok") throw new PurgeError(`session.sqlite bị hỏng sau khi xóa: ${integrity}.${saved}`);
      config
        .prepare(`DELETE FROM deleted_sessions WHERE conversation_id IN ${IDS}`)
        .run(JSON.stringify(deleted.map((d) => d.conversation_id)));
    } catch (e) {
      if (e instanceof PurgeError) throw e;
      throw new PurgeError(
        `Đã xóa các bản ghi nhưng chưa dọn xong: ${messageOf(e)}. Phần sót của nội dung có thể vẫn còn trong session.sqlite, hãy chạy lại lệnh này.${saved}`,
        { cause: e },
      );
    }
    result.bytesAfter = sizeOf(sessionPath);
    return result;
  } finally {
    for (const db of open) {
      try {
        setJournal(db, "wal");
      } catch {
        // Keep the first error; the server sets WAL mode itself when it opens the file.
      }
      db.close();
    }
  }
}

/** The list, read without disturbing a running server. */
function peekDeleted(configPath: string): DeletedSession[] {
  const db = new Database(configPath, { fileMustExist: true, timeout: 500 });
  try {
    return listDeleted(db);
  } catch (e) {
    throw isBusy(e) ? runningError(e) : e;
  } finally {
    db.close();
  }
}

function listDeleted(config: Db): DeletedSession[] {
  const table = config.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'deleted_sessions'").get();
  if (table === undefined) return [];
  return config.prepare("SELECT conversation_id, slug FROM deleted_sessions ORDER BY deleted_at, slug").all() as DeletedSession[];
}

/**
 * Take the file for this connection alone, until it closes. Every open WAL connection holds a shared lock on the file,
 * even an idle one, so this fails while the server runs. It writes nothing, unlike a switch of the journal mode.
 */
function lock<T extends Db>(db: T, open: Db[]): T {
  try {
    db.exec("PRAGMA locking_mode = EXCLUSIVE");
    db.exec("BEGIN EXCLUSIVE; COMMIT");
  } catch (e) {
    db.close();
    throw isBusy(e) ? runningError(e) : e;
  }
  open.push(db);
  return db;
}

const runningError = (cause: unknown) => new PurgeError("Server đang chạy. Hãy tắt server rồi chạy lại.", { cause });

/** SQLITE_BUSY, from either library. */
function isBusy(e: unknown): boolean {
  const { code, errcode } = e as { code?: unknown; errcode?: unknown };
  return (typeof code === "string" && code.startsWith("SQLITE_BUSY")) || (typeof errcode === "number" && (errcode & 0xff) === 5);
}

function setJournal(db: Db, mode: "delete" | "wal"): void {
  const row = db.prepare(`PRAGMA journal_mode = ${mode}`).get() as { journal_mode: string };
  if (row.journal_mode !== mode) throw new Error(`journal_mode is ${row.journal_mode}, not ${mode}`);
}

function checkLayout(session: Db): void {
  const differs = (what: string) =>
    new PurgeError(`session.sqlite không đúng cấu trúc của pi-durable 1.8.0: ${what}. Chưa xóa gì.`);
  for (const [table, expected] of Object.entries(LAYOUT)) {
    const columns = session.prepare("SELECT name, type FROM pragma_table_xinfo(?)").all(table) as { name: string; type: string }[];
    if (columns.length === 0) throw differs(`thiếu bảng "${table}"`);
    const actual = columns.map((c) => `${c.name} ${c.type}`);
    if (actual.join() !== expected.join()) throw differs(`bảng "${table}" có các cột (${actual.join(", ")})`);
  }
  const objects = session.prepare("SELECT type, name FROM sqlite_schema WHERE type != 'index'").all() as {
    type: string;
    name: string;
  }[];
  for (const { type, name } of objects) {
    if (type !== "table" || !Object.hasOwn(LAYOUT, name)) throw differs(`có thêm "${name}" (${type})`);
  }
  const version = (session.prepare("SELECT version FROM durable_schema").get() as { version: number } | undefined)?.version;
  if (version !== SCHEMA_VERSION) throw differs(`phiên bản ${version}, cần ${SCHEMA_VERSION}`);
}

/** The listed conversations and all they own, as a JSON array; throws when one of them must stay. */
function plan(session: Db, config: Db, deleted: DeletedSession[]): string {
  const listed = deleted.map(({ conversation_id: id, slug }) => {
    if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id))) {
      throw new PurgeError(`Session "${slug}" có mã hội thoại không hợp lệ: ${id}. Chưa xóa gì.`);
    }
    return Number(id);
  });
  // An owned conversation names the task that created it and that task's conversation.
  const rows = session
    .prepare(
      `WITH RECURSIVE doomed(id) AS (
         SELECT value FROM json_each(?)
         UNION SELECT c.id FROM doomed JOIN conversations c ON c.owner_conversation_id = doomed.id
         UNION SELECT c.id FROM doomed JOIN tasks t ON t.conversation_id = doomed.id JOIN conversations c ON c.owner_task_id = t.id
       ) SELECT id FROM doomed`,
    )
    .all(JSON.stringify(listed)) as { id: number }[];
  const ids = new Set(rows.map((r) => r.id));
  if (ids.has(ROOT_CONVERSATION_ID)) throw new PurgeError("Không thể xóa hội thoại gốc. Chưa xóa gì.");
  const sessions = config.prepare("SELECT slug, conversation_id FROM sessions").all() as DeletedSession[];
  const used = sessions.find((s) => ids.has(Number(s.conversation_id)));
  if (used !== undefined) {
    throw new PurgeError(`Session "${used.slug}" vẫn đang dùng hội thoại ${used.conversation_id}. Chưa xóa gì.`);
  }
  const doomed = JSON.stringify([...ids]);
  const fork = session
    .prepare(
      `SELECT id, json_extract(record, '$.parent.conversationId') AS parent FROM conversations
       WHERE parent IN ${IDS} AND id NOT IN ${IDS}`,
    )
    .get(doomed, doomed) as { id: number; parent: number } | undefined;
  if (fork !== undefined) {
    throw new PurgeError(
      `Hội thoại ${fork.id} được tách ra từ hội thoại ${fork.parent} cần xóa và vẫn dùng lịch sử của nó. Chưa xóa gì.`,
    );
  }
  return doomed;
}

function count(session: Db, table: "conversations" | "entries", column: string, doomed: string): number {
  return (session.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} IN ${IDS}`).get(doomed) as { n: number }).n;
}

/** Write standalone copies to the new folder `dir`. */
function backup(dir: string, files: Record<string, Db>): void {
  let created = false;
  try {
    mkdirSync(join(dir, ".."), { recursive: true });
    mkdirSync(dir); // fails if it exists: never overwrite a backup
    created = true;
    for (const [name, db] of Object.entries(files)) {
      const path = join(dir, name);
      // Includes what is still in the WAL. A file copy could not read the locked bytes of a file over 1 GiB on Windows.
      db.prepare("VACUUM INTO ?").run(path);
      const fd = openSync(path, "r+");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
  } catch (e) {
    if (created) rmSync(dir, { recursive: true, force: true });
    throw new PurgeError(`Không sao lưu được vào ${dir}: ${messageOf(e)}. Chưa xóa gì.`, { cause: e });
  }
}

/** `durable_metadata` and `record_ids` stay, so that no ID is used again. */
function erase(session: Db, doomed: string): void {
  const documents = `SELECT id FROM documents WHERE (scope_kind = 'conversation' AND owner_id IN ${IDS})
    OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM tasks WHERE conversation_id IN ${IDS}))`;
  session.exec("BEGIN IMMEDIATE");
  try {
    session.prepare(`DELETE FROM document_revisions WHERE document_id IN (${documents})`).run(doomed, doomed);
    session.prepare(`DELETE FROM documents WHERE id IN (${documents})`).run(doomed, doomed);
    for (const table of ["entries", "submissions", "tasks"]) {
      session.prepare(`DELETE FROM ${table} WHERE conversation_id IN ${IDS}`).run(doomed);
    }
    session.prepare(`DELETE FROM conversations WHERE id IN ${IDS}`).run(doomed);
    session.exec("COMMIT");
  } catch (e) {
    try {
      session.exec("ROLLBACK");
    } catch {
      // SQLite already rolled back, as it does when the disk is full.
    }
    throw e;
  }
}

/** Local time as yyyyMMdd-HHmmss. */
function stamp(ms: number): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
}

const sizeOf = (path: string) => statSync(path, { throwIfNoEntry: false })?.size ?? 0;
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
