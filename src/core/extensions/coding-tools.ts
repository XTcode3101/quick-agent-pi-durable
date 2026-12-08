import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import type { CodingToolName } from "../types.ts";

/** The `coding-tools` extension with only the named tools. Installing it again replaces the previous selection. */
export function buildCodingToolsExtension(names: readonly CodingToolName[]): Extension {
  return defineExtension({
    name: "coding-tools",
    tools: [
      ...(names.includes("read") ? [createReadTool()] : []),
      ...(names.includes("write") ? [createWriteTool()] : []),
      ...(names.includes("edit") ? [createEditTool()] : []),
      ...(names.includes("bash") ? [createBashTool()] : []),
    ],
  });
}
