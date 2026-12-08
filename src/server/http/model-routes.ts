import type { Hono } from "hono";
import type { App } from "../app.ts";
import { normalizeBaseUrl } from "../../core/model.ts";
import type { StoredModel } from "../../data/types.ts";
import { HttpError, jsonBody } from "./conversations.ts";

const MODEL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const BAD_BASE_URL = "Base URL phải bắt đầu bằng http:// hoặc https://.";

/** What the API shows of a model: never the key. */
function publicModel(m: StoredModel) {
  return {
    name: m.name,
    baseUrl: m.baseUrl,
    modelId: m.modelId,
    contextWindow: m.contextWindow ?? null,
    maxTokens: m.maxTokens ?? null,
    active: m.active,
    hasKey: m.apiKey !== undefined && m.apiKey !== "",
  };
}

function optionalCount(body: Record<string, unknown>, field: "contextWindow" | "maxTokens", label: string): number | undefined {
  const v = body[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) throw new HttpError(400, `${label} phải là số nguyên dương.`);
  return v;
}

export function registerModelRoutes(hono: Hono, app: App): void {
  const { config } = app;
  const existing = (name: string): StoredModel => {
    const m = config.getModel(name);
    if (m === undefined) throw new HttpError(404, `Không tìm thấy model: ${name}`);
    return m;
  };
  /** Answer once the agent runs on the change, so the next request already sees it; 404 if it was deleted meanwhile. */
  const applied = async (name: string) => {
    await app.idle();
    return existing(name);
  };

  hono.get("/api/models", (c) => c.json(config.listModels().map(publicModel)));

  hono.put("/api/models/:name", async (c) => {
    const name = c.req.param("name");
    if (!MODEL_NAME_RE.test(name)) {
      throw new HttpError(400, "Tên model chỉ gồm chữ không dấu, số, dấu chấm, - và _, bắt đầu bằng chữ hoặc số, tối đa 64 ký tự.");
    }
    const body = await jsonBody(c);
    if (typeof body.baseUrl !== "string") throw new HttpError(400, BAD_BASE_URL);
    let baseUrl: string;
    try {
      baseUrl = normalizeBaseUrl(body.baseUrl);
    } catch {
      throw new HttpError(400, BAD_BASE_URL);
    }
    const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
    if (modelId === "") throw new HttpError(400, "Cần nhập Model ID.");
    if (body.apiKey !== undefined && typeof body.apiKey !== "string") throw new HttpError(400, "apiKey must be a string");
    // An empty or missing key keeps the stored one.
    const given = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    const apiKey = given === "" ? config.getModel(name)?.apiKey : given;
    config.upsertModel({
      name,
      baseUrl,
      modelId,
      apiKey,
      contextWindow: optionalCount(body, "contextWindow", "Context window"),
      maxTokens: optionalCount(body, "maxTokens", "Max tokens"),
    });
    return c.json(publicModel(await applied(name)));
  });

  hono.post("/api/models/:name/activate", async (c) => {
    const name = c.req.param("name");
    existing(name);
    config.activateModel(name);
    return c.json(publicModel(await applied(name)));
  });

  hono.delete("/api/models/:name", async (c) => {
    const name = c.req.param("name");
    const wasActive = existing(name).active;
    config.deleteModel(name);
    const activated = wasActive ? config.listModels().find((m) => m.active)?.name : undefined;
    await app.idle();
    return c.json({ ok: true, ...(activated === undefined ? {} : { activated }) });
  });
}
