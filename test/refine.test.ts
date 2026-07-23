import { afterEach, describe, expect, it } from "vitest";
import { applyRefinement } from "../refine.js";
import { withTempDecks, connectClient } from "./helpers.js";
import type { Card } from "../decks.js";

describe("applyRefinement (pure)", () => {
  it("returns null when the front is not found", () => {
    const cards: Card[] = [{ front: "a", back: "1" }];
    expect(applyRefinement(cards, "missing", [{ front: "x", back: "y" }])).toBeNull();
  });

  it("replaces the card at its original index with the new cards", () => {
    const cards: Card[] = [
      { front: "before", back: "0" },
      { front: "target", back: "1" },
      { front: "after", back: "2" },
    ];
    const result = applyRefinement(cards, "target", [
      { front: "split-a", back: "1a" },
      { front: "split-b", back: "1b" },
    ]);
    expect(result?.map((c) => c.front)).toEqual(["before", "split-a", "split-b", "after"]);
  });

  it("gives only the first replacement the original card's due/srs", () => {
    const srs = {
      due: "2026-08-01T00:00:00.000Z",
      stability: 5,
      difficulty: 3,
      elapsed_days: 1,
      scheduled_days: 4,
      reps: 2,
      lapses: 0,
      learning_steps: 0,
      state: 2,
    };
    const cards: Card[] = [{ front: "target", back: "1", due: "2026-08-01", srs }];
    const result = applyRefinement(cards, "target", [
      { front: "split-a", back: "1a" },
      { front: "split-b", back: "1b" },
    ])!;
    expect(result[0].due).toBe("2026-08-01");
    expect(result[0].srs).toEqual(srs);
    expect(result[1].due).toBeUndefined();
    expect(result[1].srs).toBeUndefined();
  });

  it("leaves a brand-new card's siblings without due/srs too (nothing to inherit)", () => {
    const cards: Card[] = [{ front: "target", back: "1" }];
    const result = applyRefinement(cards, "target", [{ front: "rewrite", back: "1r" }])!;
    expect(result[0].due).toBeUndefined();
    expect(result[0].srs).toBeUndefined();
  });
});

describe("refine_card / apply_refinement wiring", () => {
  afterEach(async () => {
    delete process.env.MEMORA_DECKS;
  });

  it("refine_card is read-only and returns drafting instructions, not a mutation", async () => {
    const { path: decksPath, cleanup } = await withTempDecks({
      Geo: [{ front: "Name four European capitals.", back: "Paris, Berlin, Rome, Madrid" }],
    });
    const { createServer } = await import("../server.js");
    const { readFile } = await import("node:fs/promises");
    const before = await readFile(decksPath, "utf-8");

    const client = await connectClient(createServer());
    const result = await client.callTool({
      name: "refine_card",
      arguments: { deck_name: "Geo", front: "Name four European capitals.", mode: "split" },
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { front: string; mode: string; lintReasons: string[] };
    expect(structured.front).toBe("Name four European capitals.");
    expect(structured.mode).toBe("split");
    expect(structured.lintReasons.length).toBeGreaterThan(0); // list-style answer should be flagged

    const after = await readFile(decksPath, "utf-8");
    expect(after).toBe(before); // nothing was written to disk

    await cleanup();
  });

  it("refine_card errors on an unknown card", async () => {
    const { cleanup } = await withTempDecks({ Geo: [{ front: "x", back: "y" }] });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({
      name: "refine_card",
      arguments: { deck_name: "Geo", front: "nope", mode: "rewrite" },
    });
    expect(result.isError).toBe(true);

    await cleanup();
  });

  it("apply_refinement refuses to persist without user_approved", async () => {
    const { cleanup } = await withTempDecks({ Geo: [{ front: "x", back: "y" }] });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({
      name: "apply_refinement",
      arguments: {
        deck_name: "Geo",
        front: "x",
        new_cards: [{ front: "x2", back: "y2" }],
        user_approved: false,
      },
    });
    expect(result.isError).toBe(true);

    await cleanup();
  });

  it("apply_refinement persists approved replacements and reports them", async () => {
    const { cleanup } = await withTempDecks({
      Geo: [{ front: "Name three European capitals.", back: "Paris, Berlin, Rome" }],
    });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({
      name: "apply_refinement",
      arguments: {
        deck_name: "Geo",
        front: "Name three European capitals.",
        new_cards: [
          { front: "Capital of France?", back: "Paris" },
          { front: "Capital of Germany?", back: "Berlin" },
          { front: "Capital of Italy?", back: "Rome" },
        ],
        user_approved: true,
      },
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { count: number; cards: { front: string }[] };
    expect(structured.count).toBe(3);
    expect(structured.cards.map((c) => c.front)).toEqual([
      "Capital of France?",
      "Capital of Germany?",
      "Capital of Italy?",
    ]);

    await cleanup();
  });
});
