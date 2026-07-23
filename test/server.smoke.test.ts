/**
 * Smoke test for the connectClient/withTempDecks harness itself: exercises a
 * real tool handler end-to-end over the in-memory transport. Description
 * content is asserted more thoroughly in server.descriptions.test.ts.
 */
import { afterEach, describe, expect, it } from "vitest";
import { withTempDecks, connectClient } from "./helpers.js";

describe("createServer via in-memory transport", () => {
  afterEach(async () => {
    delete process.env.MEMORA_DECKS;
  });

  it("lists the registered tools", async () => {
    const { cleanup } = await withTempDecks({ Seed: [{ front: "x", back: "y" }] });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "review_deck",
        "study",
        "create_deck",
        "create_quiz",
        "edit_card",
        "rename_deck",
        "delete_card",
        "delete_deck",
        "due_today",
      ]),
    );

    await cleanup();
  });

  it("round-trips create_deck through the real handler", async () => {
    const { cleanup } = await withTempDecks({ Seed: [{ front: "x", back: "y" }] });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({
      name: "create_deck",
      arguments: { deck_name: "Geo", cards: [{ front: "Capital of Peru?", back: "Lima" }] },
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { deck: string; count: number };
    expect(structured.deck).toBe("Geo");
    expect(structured.count).toBe(1);

    await cleanup();
  });
});
