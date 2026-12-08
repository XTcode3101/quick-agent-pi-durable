import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import type { PiDurableHarnessOptions } from "../core/harness.ts";
import { type App, createApp } from "./app.ts";
import { resolveTokens } from "./http/auth.ts";
import { createHttpApp } from "./http/server.ts";

export interface ServerOptions {
  port: number;
  host: string;
  dataDir: string;
  workspaceDir: string;
  /** Run this model instead of the one configured in the dashboard (tests). */
  provider?: PiDurableHarnessOptions["provider"];
  dashboardToken: string;
  /** Static UI root override (tests). */
  publicDir?: string;
}

export interface RunningServer {
  app: App;
  /** The port actually bound (useful with `port: 0`). */
  port: number;
  /** Close the HTTP server, then the app. */
  close(): Promise<void>;
}

export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  const app = await createApp({
    dataDir: opts.dataDir,
    workspaceDir: opts.workspaceDir,
    provider: opts.provider,
  });
  const hono = createHttpApp(app, { dashboardToken: opts.dashboardToken, publicDir: opts.publicDir });
  let server: ReturnType<typeof serve>;
  let port: number;
  try {
    port = await new Promise<number>((resolvePort, reject) => {
      server = serve({ fetch: hono.fetch, port: opts.port, hostname: opts.host }, (info) => resolvePort(info.port));
      server.once("error", reject);
    });
  } catch (e) {
    await app.close().catch(() => undefined);
    throw e;
  }
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= (async () => {
      // Open SSE streams would keep close() waiting forever.
      const s = server as unknown as { closeAllConnections?: () => void };
      const closed = new Promise<void>((r) => server.close(() => r()));
      s.closeAllConnections?.();
      await closed;
      await app.close();
    })();
    return closing;
  };
  return { app, port, close };
}

function lanAddresses(): string[] {
  const out: string[] = [];
  for (const infos of Object.values(networkInterfaces())) {
    for (const i of infos ?? []) if (i.family === "IPv4" && !i.internal) out.push(i.address);
  }
  return out;
}

function loadEnvFile(): void {
  if (existsSync(".env")) process.loadEnvFile(".env");
}

async function main(): Promise<void> {
  loadEnvFile();
  const env = process.env;
  const port = Number(env.PORT ?? 3031);
  const host = env.HOST ?? "0.0.0.0";
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`PORT is not a valid port: ${env.PORT}`);
  // Removes the tokens from env, so the agent's tools cannot read them.
  const { dashboardToken, generated, retired } = resolveTokens(env);
  const running = await startServer({
    port,
    host,
    dataDir: resolve(env.DATA_DIR ?? "./data"),
    workspaceDir: resolve(env.WORKSPACE_DIR ?? process.cwd()),
    dashboardToken,
  });

  console.log(`Listening on http://${host}:${running.port}`);
  if (host === "0.0.0.0" || host === "::") {
    for (const ip of lanAddresses()) console.log(`  LAN: http://${ip}:${running.port}`);
  }
  for (const name of retired) {
    console.warn(`${name} không còn được dùng: đặt DASHBOARD_TOKEN, và tạo mã chat trong dashboard, tab Chat & Widget`);
  }
  if (generated) console.log(`DASHBOARD_TOKEN chưa đặt, đã sinh ngẫu nhiên: ${dashboardToken}`);

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal} received, shutting down...`);
    running.close().then(
      () => process.exit(0),
      (e) => {
        console.error("Shutdown failed:", e instanceof Error ? e.message : e);
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

// Run only as the entry point, not when imported by tests.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error("Startup failed:", e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
