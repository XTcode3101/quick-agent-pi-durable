import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import {
  createMcpToolName,
  McpClient,
  normalizeMcpInputSchema,
  StdioTransport,
  StreamableHttpTransport,
  toLlmContent,
} from "@earendil-works/pi-mcp";
import type { McpServer } from "../types.ts";

export type McpStatus = {
  name: string;
  state: "connecting" | "connected" | "error" | "disabled";
  error?: string;
  tools: string[];
};

export type McpConnect = (server: McpServer) => Promise<McpClient>;

/** Default connector: stdio child process or Streamable HTTP, per `server.transport`. */
export const defaultConnect: McpConnect = async (server) => {
  const client = new McpClient({ name: "pi-durable-agent", version: "1.0.0" });
  try {
    if (server.transport === "stdio") {
      if (!server.command) throw new Error(`MCP server "${server.name}": command is required for stdio`);
      await client.connect(new StdioTransport({ command: server.command, args: server.args, env: server.env }));
    } else {
      if (!server.url) throw new Error(`MCP server "${server.name}": url is required for http`);
      await client.connect(new StreamableHttpTransport({ url: server.url, headers: server.headers }));
    }
  } catch (e) {
    await client.close().catch(() => undefined);
    throw e;
  }
  return client;
};

type Entry = { key: string; client?: McpClient; status: McpStatus; dropping?: boolean };

const extensionName = (server: string) => `mcp-${server}`;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Keeps MCP servers in step with configuration; each connected server becomes the extension `mcp-<name>` whose tools
 * are `mcp__<name>__<tool>`.
 *
 * Replay: tools use the default `replay: "unsafe"`. An MCP call interrupted by a crash is not re-run (the model gets
 * an `interrupted` result), because the manager cannot know whether the remote tool has side effects.
 * Connections are not durable: after a process restart the manager must `sync` again to reinstall the tools.
 */
export class McpManager {
  readonly #install: (e: Extension) => void;
  readonly #uninstall: (name: string) => void;
  readonly #connect: McpConnect;
  readonly #entries = new Map<string, Entry>();
  #queue: Promise<unknown> = Promise.resolve();

  constructor(
    install: (e: Extension) => void,
    uninstall: (name: string) => void,
    connect: McpConnect = defaultConnect,
  ) {
    this.#install = install;
    this.#uninstall = uninstall;
    this.#connect = connect;
  }

  /** Serialized: concurrent calls run one after another. */
  sync(servers: McpServer[]): Promise<void> {
    const run = this.#queue.then(() => this.#sync(servers));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  status(): McpStatus[] {
    return [...this.#entries.values()].map((e) => ({ ...e.status, tools: [...e.status.tools] }));
  }

  async close(): Promise<void> {
    await this.sync([]);
  }

  async #sync(servers: McpServer[]): Promise<void> {
    const wanted = new Map(servers.map((s) => [s.name, s]));
    for (const [name, entry] of [...this.#entries]) {
      const next = wanted.get(name);
      if (next !== undefined && entry.key === JSON.stringify(next) && entry.status.state !== "error") continue;
      await this.#drop(name, entry);
    }
    await Promise.all(
      servers
        .filter((s) => !this.#entries.has(s.name))
        .map((s) => (s.enabled ? this.#start(s) : this.#disable(s))),
    );
  }

  #disable(s: McpServer): void {
    this.#entries.set(s.name, { key: JSON.stringify(s), status: { name: s.name, state: "disabled", tools: [] } });
  }

  async #drop(name: string, entry: Entry): Promise<void> {
    entry.dropping = true;
    this.#entries.delete(name);
    if (entry.client === undefined) return;
    try {
      this.#uninstall(extensionName(name));
    } catch {
      /* not installed */
    }
    await entry.client.close().catch(() => undefined);
  }

  async #start(server: McpServer): Promise<void> {
    const entry: Entry = {
      key: JSON.stringify(server),
      status: { name: server.name, state: "connecting", tools: [] },
    };
    this.#entries.set(server.name, entry);
    let client: McpClient | undefined;
    try {
      client = await this.#connect(server);
      const connected = client;
      const tools = await connected.listTools();
      const taken = new Set<string>();
      const registrations = tools.map((tool) => {
        const name = createMcpToolName(server.name, tool.name, (n) => taken.has(n));
        taken.add(name);
        return defineTool({
          name,
          description: tool.description ?? tool.title ?? tool.name,
          parameters: normalizeMcpInputSchema(tool.inputSchema as Record<string, unknown>),
          execute: async (args: unknown) => {
            try {
              const result = await connected.callTool(tool.name, (args ?? {}) as Record<string, unknown>);
              return { output: toLlmContent(result), isError: result.isError === true };
            } catch (e) {
              return { output: [{ type: "text" as const, text: message(e) }], isError: true };
            }
          },
        });
      });
      this.#install(defineExtension({ name: extensionName(server.name), tools: registrations }));
      entry.client = connected;
      // A connection lost later (stdio child died): report `error`, remove the tools; the next sync retries.
      connected.onClose(() => {
        if (entry.dropping || this.#entries.get(server.name) !== entry) return;
        entry.client = undefined;
        entry.status = { name: server.name, state: "error", error: "connection closed", tools: [] };
        try {
          this.#uninstall(extensionName(server.name));
        } catch {
          /* not installed */
        }
      });
      entry.status = { name: server.name, state: "connected", tools: tools.map((t) => t.name) };
    } catch (e) {
      await client?.close().catch(() => undefined);
      entry.status = { name: server.name, state: "error", error: message(e), tools: [] };
    }
  }
}
