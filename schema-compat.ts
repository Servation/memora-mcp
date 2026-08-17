/**
 * Work around the MCP SDK emitting draft-07 tool schemas.
 *
 * The SDK (>=1.29) serializes tool input/output schemas as JSON Schema
 * draft-07: its zod-v4 conversion (server/zod-json-schema-compat.js) hardcodes
 * that dialect and mcp.js passes no target override. Hosts whose validator only
 * supports JSON Schema 2020-12 then reject the tool outright with "unsupported
 * dialect", which breaks every Memora tool that declares an outputSchema.
 *
 * Memora's schemas use only constructs that are identical across draft-07 and
 * 2020-12 (objects, arrays with a single `items` schema, `enum`, primitives,
 * `required`, `additionalProperties`), so relabeling the `$schema` URI to
 * 2020-12 is a safe, purely cosmetic change that lets the tools load on strict
 * hosts. This wraps a transport to rewrite that URI on outgoing tools/list
 * responses.
 */
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

const DRAFT_07 = "http://json-schema.org/draft-07/schema#";
const DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";

function relabel(schema: unknown): void {
  if (schema && typeof schema === "object") {
    const s = schema as Record<string, unknown>;
    if (s.$schema === DRAFT_07) s.$schema = DRAFT_2020_12;
  }
}

/** Rewrite draft-07 `$schema` URIs to 2020-12 on a tools/list result, in place. */
export function normalizeToolListDialect(message: JSONRPCMessage): void {
  const result = (message as { result?: { tools?: unknown } }).result;
  const tools = result?.tools;
  if (!Array.isArray(tools)) return;
  for (const tool of tools) {
    relabel((tool as { inputSchema?: unknown }).inputSchema);
    relabel((tool as { outputSchema?: unknown }).outputSchema);
  }
}

/**
 * Wrap a transport so outgoing tools/list responses advertise 2020-12 schemas.
 * Applied to every connection in createServer, so stdio, HTTP, and in-process
 * test transports all benefit.
 */
export function withSchemaDialectFix<T extends Transport>(transport: T): T {
  const send = transport.send.bind(transport);
  transport.send = (message: JSONRPCMessage, options?: Parameters<Transport["send"]>[1]) => {
    normalizeToolListDialect(message);
    return send(message, options);
  };
  return transport;
}
