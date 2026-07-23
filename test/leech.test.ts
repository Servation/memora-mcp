import { afterEach, describe, expect, it } from "vitest";
import { isLeech } from "../scheduling.js";
import { withTempDecks, connectClient } from "./helpers.js";
import type { Card, FsrsState } from "../decks.js";

function srsWithLapses(lapses: number): FsrsState {
  return {
    due: "2026-08-01T00:00:00.000Z",
    stability: 1,
    difficulty: 5,
    elapsed_days: 1,
    scheduled_days: 1,
    reps: lapses + 1,
    lapses,
    learning_steps: 0,
    state: 2,
  };
}

describe("isLeech", () => {
  it("is false for a card with no srs (never reviewed)", () => {
    expect(isLeech({ front: "a", back: "b" })).toBe(false);
  });

  it("is false at 2 lapses and true at the 3-lapse threshold", () => {
    const twoLapses: Card = { front: "a", back: "b", srs: srsWithLapses(2) };
    const threeLapses: Card = { front: "a", back: "b", srs: srsWithLapses(3) };
    expect(isLeech(twoLapses)).toBe(false);
    expect(isLeech(threeLapses)).toBe(true);
  });
});

describe("leech surfacing", () => {
  afterEach(async () => {
    delete process.env.MEMORA_DECKS;
  });

  it("due_today lists struggling cards and nudges toward refine_card", async () => {
    const { cleanup } = await withTempDecks({
      Hard: [
        { front: "Forgotten fact", back: "answer", due: "2020-01-01", srs: srsWithLapses(4) },
        { front: "Easy fact", back: "answer", due: "2020-01-01", srs: srsWithLapses(0) },
      ],
    });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({ name: "due_today", arguments: {} });
    const structured = result.structuredContent as { leeches: { deck: string; front: string; lapses: number }[] };
    expect(structured.leeches).toEqual([{ deck: "Hard", front: "Forgotten fact", lapses: 4 }]);
    expect((result.content as { type: string; text: string }[])[0].text).toMatch(/Struggling cards/);
    expect((result.content as { type: string; text: string }[])[0].text).toMatch(/refine_card/);

    await cleanup();
  });

  it("due_today reports no leeches when nothing has 3+ lapses", async () => {
    const { cleanup } = await withTempDecks({
      Easy: [{ front: "a", back: "b", due: "2020-01-01", srs: srsWithLapses(1) }],
    });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({ name: "due_today", arguments: {} });
    const structured = result.structuredContent as { leeches: unknown[] };
    expect(structured.leeches).toEqual([]);

    await cleanup();
  });

  it("review_deck surfaces leeches for the reviewed deck", async () => {
    const { cleanup } = await withTempDecks({
      Hard: [{ front: "Forgotten fact", back: "answer", due: "2020-01-01", srs: srsWithLapses(5) }],
    });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({ name: "review_deck", arguments: { deck_name: "Hard" } });
    const structured = result.structuredContent as { leeches?: { front: string; lapses: number }[] };
    expect(structured.leeches).toEqual([{ deck: "Hard", front: "Forgotten fact", lapses: 5 }]);

    await cleanup();
  });

  it("review_deck omits leeches entirely when there are none", async () => {
    const { cleanup } = await withTempDecks({ Easy: [{ front: "a", back: "b" }] });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({ name: "review_deck", arguments: { deck_name: "Easy" } });
    const structured = result.structuredContent as { leeches?: unknown };
    expect(structured.leeches).toBeUndefined();

    await cleanup();
  });

  it("study merges leeches across every deck under the studied path", async () => {
    const { cleanup } = await withTempDecks({
      "Topic::A": [{ front: "Struggling A", back: "x", due: "2020-01-01", srs: srsWithLapses(3) }],
      "Topic::B": [{ front: "Struggling B", back: "y", due: "2020-01-01", srs: srsWithLapses(3) }],
    });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());

    const result = await client.callTool({ name: "study", arguments: { path: "Topic" } });
    const structured = result.structuredContent as { leeches?: { front: string }[] };
    expect(structured.leeches?.map((l) => l.front).sort()).toEqual(["Struggling A", "Struggling B"]);

    await cleanup();
  });
});
