import { afterEach, describe, expect, it } from "vitest";
import { withTempDecks, connectClient } from "./helpers.js";

describe("capture / apply_capture wiring", () => {
  afterEach(async () => {
    delete process.env.MEMORA_DECKS;
  });

  it("capture is read-only and reports whether the deck exists", async () => {
    const { path: decksPath, cleanup } = await withTempDecks({
      Bugs: [{ front: "x", back: "y" }],
    });
    const { createServer } = await import("../server.js");
    const { readFile } = await import("node:fs/promises");
    const before = await readFile(decksPath, "utf-8");

    const client = await connectClient(createServer());
    const result = await client.callTool({
      name: "capture",
      arguments: {
        deck_name: "Bugs",
        text: "Spent an hour on a null pointer because the API returns undefined, not null, on a missing field.",
      },
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { deck: string; deckExists: boolean };
    expect(structured.deck).toBe("Bugs");
    expect(structured.deckExists).toBe(true);

    const after = await readFile(decksPath, "utf-8");
    expect(after).toBe(before); // nothing was written to disk

    await cleanup();
  });

  it("capture reports a brand-new deck as not existing yet", async () => {
    const { cleanup } = await withTempDecks({ Seed: [{ front: "x", back: "y" }] });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({
      name: "capture",
      arguments: { deck_name: "Brand New Deck", text: "Something worth remembering." },
    });

    const structured = result.structuredContent as { deckExists: boolean };
    expect(structured.deckExists).toBe(false);

    await cleanup();
  });

  it("capture rejects empty text", async () => {
    const { cleanup } = await withTempDecks({ Seed: [{ front: "x", back: "y" }] });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({
      name: "capture",
      arguments: { deck_name: "Seed", text: "   " },
    });
    expect(result.isError).toBe(true);

    await cleanup();
  });

  it("apply_capture refuses to persist without user_approved", async () => {
    const { cleanup } = await withTempDecks({ Seed: [{ front: "x", back: "y" }] });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({
      name: "apply_capture",
      arguments: {
        deck_name: "Bugs",
        cards: [{ front: "What does a missing field return from this API?", back: "undefined" }],
        user_approved: false,
      },
    });
    expect(result.isError).toBe(true);

    await cleanup();
  });

  it("apply_capture creates a new deck when it doesn't exist yet", async () => {
    const { cleanup } = await withTempDecks({ Seed: [{ front: "x", back: "y" }] });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({
      name: "apply_capture",
      arguments: {
        deck_name: "Bugs",
        cards: [{ front: "What does a missing field return from this API?", back: "undefined" }],
        user_approved: true,
      },
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { deck: string; count: number; availableDecks: string[] };
    expect(structured.deck).toBe("Bugs");
    expect(structured.count).toBe(1);
    expect(structured.availableDecks).toContain("Bugs");

    await cleanup();
  });

  it("apply_capture appends to an existing deck rather than replacing it", async () => {
    const { cleanup } = await withTempDecks({ Bugs: [{ front: "old", back: "card" }] });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({
      name: "apply_capture",
      arguments: {
        deck_name: "Bugs",
        cards: [{ front: "new", back: "card" }],
        user_approved: true,
      },
    });

    const structured = result.structuredContent as { cards: { front: string }[] };
    expect(structured.cards.map((c) => c.front)).toEqual(["old", "new"]);

    await cleanup();
  });

  it("apply_capture rejects more than 3 cards", async () => {
    const { cleanup } = await withTempDecks({ Seed: [{ front: "x", back: "y" }] });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({
      name: "apply_capture",
      arguments: {
        deck_name: "Bugs",
        cards: [
          { front: "a", back: "1" },
          { front: "b", back: "2" },
          { front: "c", back: "3" },
          { front: "d", back: "4" },
        ],
        user_approved: true,
      },
    });
    expect(result.isError).toBe(true);

    await cleanup();
  });
});
