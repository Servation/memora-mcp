/**
 * The SDK emits tool schemas as draft-07, which strict 2020-12-only hosts
 * reject ("unsupported dialect"). createServer wraps its transport to relabel
 * the dialect; this guards that every tool's input/output schema advertises
 * 2020-12 over the wire, and unit-tests the relabeling helper directly.
 */
import { afterEach, describe, expect, it } from "vitest";
import { normalizeToolListDialect } from "../schema-compat.js";
import { withTempDecks, connectClient } from "./helpers.js";

const DRAFT_07 = "http://json-schema.org/draft-07/schema#";
const DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";

describe("normalizeToolListDialect", () => {
  it("rewrites draft-07 to 2020-12 on input and output schemas, in place", () => {
    const message = {
      jsonrpc: "2.0" as const,
      id: 1,
      result: {
        tools: [
          { name: "a", inputSchema: { $schema: DRAFT_07 }, outputSchema: { $schema: DRAFT_07 } },
          { name: "b", inputSchema: { $schema: DRAFT_07 } }, // no outputSchema
        ],
      },
    };
    normalizeToolListDialect(message);
    expect(message.result.tools[0].inputSchema.$schema).toBe(DRAFT_2020_12);
    expect(message.result.tools[0].outputSchema!.$schema).toBe(DRAFT_2020_12);
    expect(message.result.tools[1].inputSchema.$schema).toBe(DRAFT_2020_12);
  });

  it("ignores messages that aren't a tools/list result", () => {
    const message = { jsonrpc: "2.0" as const, id: 1, result: { content: [] } };
    expect(() => normalizeToolListDialect(message)).not.toThrow();
  });
});

describe("createServer advertises 2020-12 schemas", () => {
  afterEach(async () => {
    delete process.env.MEMORA_DECKS;
  });

  it("emits 2020-12 (never draft-07) for every tool's input and output schema", async () => {
    const { cleanup } = await withTempDecks({ Seed: [{ front: "x", back: "y" }] });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());
    const { tools } = await client.listTools();

    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      const inSchema = tool.inputSchema as { $schema?: string } | undefined;
      const outSchema = tool.outputSchema as { $schema?: string } | undefined;
      if (inSchema?.$schema) expect(inSchema.$schema, `${tool.name} inputSchema`).toBe(DRAFT_2020_12);
      if (outSchema?.$schema) expect(outSchema.$schema, `${tool.name} outputSchema`).toBe(DRAFT_2020_12);
    }

    await cleanup();
  });
});
