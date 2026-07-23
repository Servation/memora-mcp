import { afterEach, describe, expect, it } from "vitest";
import { lintCard, lintCards } from "../lint.js";
import { withTempDecks, connectClient } from "./helpers.js";

describe("lintCard", () => {
  it("flags a front over the length guideline", () => {
    const reasons = lintCard({ front: "x".repeat(201), back: "y" });
    expect(reasons.some((r) => r.includes("over the 200-char guideline"))).toBe(true);
  });

  it("does not flag a front at or under the length guideline", () => {
    const reasons = lintCard({ front: "x".repeat(200), back: "y" });
    expect(reasons.some((r) => r.includes("char guideline"))).toBe(false);
  });

  it("flags yes/no-shaped fronts", () => {
    expect(lintCard({ front: "Is Python dynamically typed?", back: "Yes" }).some((r) => r.includes("yes/no"))).toBe(
      true,
    );
    expect(lintCard({ front: "Does TCP guarantee ordering?", back: "Guaranteed" }).some((r) => r.includes("yes/no"))).toBe(
      true,
    );
  });

  it("does not flag a wh-question with a non-boolean answer", () => {
    expect(lintCard({ front: "Which layer handles routing in the OSI model?", back: "Network" })).toEqual([]);
  });

  it("flags a list-style answer on a plain flashcard", () => {
    const reasons = lintCard({ front: "Name the primary colors.", back: "red, blue, green, yellow" });
    expect(reasons.some((r) => r.includes("lists 4 items"))).toBe(true);
  });

  it("does not apply the list rule to multiple-choice cards", () => {
    const reasons = lintCard({
      front: "Which is a primary color?",
      back: "red",
      options: ["red", "blue", "green", "yellow"],
    });
    expect(reasons.some((r) => r.includes("lists"))).toBe(false);
  });

  it("flags answer leakage in the front", () => {
    const reasons = lintCard({ front: "The capital of France is Paris. What is it?", back: "Paris" });
    expect(reasons.some((r) => r.includes("leakage"))).toBe(true);
  });

  it("does not flag a short/common back as leakage", () => {
    // "a" is too short to be a meaningful leakage signal (would false-positive on articles).
    expect(lintCard({ front: "What comes before a noun in English?", back: "a" })).toEqual([]);
  });

  it("returns multiple reasons when a card trips more than one rule", () => {
    const reasons = lintCard({ front: "Is the answer yes?", back: "yes" });
    expect(reasons.length).toBeGreaterThan(1);
  });

  it("returns no reasons for a clean card", () => {
    expect(lintCard({ front: "What year was the Transformer introduced?", back: "2017" })).toEqual([]);
  });
});

describe("lintCards", () => {
  it("only returns cards with issues, tagged with their front", () => {
    const flags = lintCards([
      { front: "What year was the Transformer introduced?", back: "2017" },
      { front: "Is this clean?", back: "no" },
    ]);
    expect(flags).toEqual([{ front: "Is this clean?", reasons: expect.any(Array) }]);
    expect(flags[0].reasons.length).toBeGreaterThan(0);
  });
});

describe("linting wired into create_deck", () => {
  afterEach(async () => {
    delete process.env.MEMORA_DECKS;
  });

  it("saves a yes/no card but flags it in the result", async () => {
    const { cleanup } = await withTempDecks({ Seed: [{ front: "x", back: "y" }] });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({
      name: "create_deck",
      arguments: { deck_name: "Bad", cards: [{ front: "Is water wet?", back: "Yes" }] },
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { count: number; lintFlags?: { front: string }[] };
    expect(structured.count).toBe(1); // the card was saved despite the flag
    expect(structured.lintFlags).toHaveLength(1);
    expect(structured.lintFlags?.[0].front).toBe("Is water wet?");
    expect((result.content as { type: string; text: string }[])[0].text).toMatch(/Card-quality flags/);

    await cleanup();
  });

  it("omits lintFlags entirely when every card is clean", async () => {
    const { cleanup } = await withTempDecks({ Seed: [{ front: "x", back: "y" }] });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({
      name: "create_deck",
      arguments: { deck_name: "Good", cards: [{ front: "What year was the Transformer introduced?", back: "2017" }] },
    });

    const structured = result.structuredContent as { lintFlags?: unknown };
    expect(structured.lintFlags).toBeUndefined();

    await cleanup();
  });
});
