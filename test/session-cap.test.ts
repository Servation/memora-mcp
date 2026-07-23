import { afterEach, describe, expect, it } from "vitest";
import { withTempDecks, connectClient } from "./helpers.js";
import type { Card, DeckMap } from "../decks.js";

/** N cards, half already due (so they'd sort ahead of the rest), half brand new. */
function bigDeck(n: number): Card[] {
  return Array.from({ length: n }, (_, i) =>
    i < n / 2 ? { front: `due-${i}`, back: `${i}`, due: "2020-01-01" } : { front: `new-${i}`, back: `${i}` },
  );
}

describe("session-size cap", () => {
  afterEach(async () => {
    delete process.env.MEMORA_DECKS;
  });

  it("review_deck caps at 20 by default and reports the remainder", async () => {
    const decks: DeckMap = { Big: bigDeck(30) };
    const { cleanup } = await withTempDecks(decks);
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({ name: "review_deck", arguments: { deck_name: "Big" } });
    const structured = result.structuredContent as { count: number; remainingCount?: number };
    expect(structured.count).toBe(20);
    expect(structured.remainingCount).toBe(10);
    expect((result.content as { type: string; text: string }[])[0].text).toMatch(/Showing 20 of 30/);

    await cleanup();
  });

  it("review_deck honors a custom limit", async () => {
    const decks: DeckMap = { Big: bigDeck(30) };
    const { cleanup } = await withTempDecks(decks);
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({
      name: "review_deck",
      arguments: { deck_name: "Big", limit: 5 },
    });
    const structured = result.structuredContent as { count: number; remainingCount?: number };
    expect(structured.count).toBe(5);
    expect(structured.remainingCount).toBe(25);

    await cleanup();
  });

  it("review_deck omits remainingCount when everything fits", async () => {
    const decks: DeckMap = { Small: bigDeck(3) };
    const { cleanup } = await withTempDecks(decks);
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({ name: "review_deck", arguments: { deck_name: "Small" } });
    const structured = result.structuredContent as { count: number; remainingCount?: number };
    expect(structured.count).toBe(3);
    expect(structured.remainingCount).toBeUndefined();

    await cleanup();
  });

  it("due cards survive the cap over new cards", async () => {
    // 15 due, 15 new; a 20-card cap should show all 15 due plus 5 new, not drop any due card.
    const decks: DeckMap = { Big: bigDeck(30) };
    const { cleanup } = await withTempDecks(decks);
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({ name: "review_deck", arguments: { deck_name: "Big" } });
    const structured = result.structuredContent as { cards: { front: string }[] };
    const dueShown = structured.cards.filter((c) => c.front.startsWith("due-")).length;
    expect(dueShown).toBe(15);

    await cleanup();
  });

  it("study caps a merged multi-deck session the same way", async () => {
    const decks: DeckMap = {
      "Topic::A": bigDeck(15),
      "Topic::B": bigDeck(15),
    };
    const { cleanup } = await withTempDecks(decks);
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({ name: "study", arguments: { path: "Topic" } });
    const structured = result.structuredContent as { count: number; remainingCount?: number };
    expect(structured.count).toBe(20);
    expect(structured.remainingCount).toBe(10);

    await cleanup();
  });
});
