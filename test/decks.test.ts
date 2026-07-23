import { afterEach, describe, expect, it } from "vitest";
import { withTempDecks } from "./helpers.js";
import {
  parseDecks,
  isCloze,
  quizDeckNames,
  orderAndSlim,
  slimOf,
  type Tagged,
} from "../decks.js";

describe("parseDecks", () => {
  it("keeps well-formed cards and drops malformed ones", () => {
    const raw = JSON.stringify({
      Geo: [
        { front: "Capital of Peru?", back: "Lima" },
        { front: "missing back" },
        { back: "missing front" },
        "not an object",
      ],
    });
    const decks = parseDecks(raw);
    expect(decks.Geo).toEqual([{ front: "Capital of Peru?", back: "Lima" }]);
  });

  it("drops decks that end up empty and falls back if nothing survives", () => {
    const raw = JSON.stringify({ Empty: [{ back: "no front" }] });
    const decks = parseDecks(raw);
    // Empty deck was dropped, and since no decks survived, the built-in fallback kicks in.
    expect(decks.Empty).toBeUndefined();
    expect(decks["Countries & Capitals"]).toEqual([
      { front: "Capital of France?", back: "Paris" },
      { front: "Capital of Japan?", back: "Tokyo" },
    ]);
  });

  it("keeps options for quiz cards and drops due/srs when malformed", () => {
    const raw = JSON.stringify({
      Trivia: [
        { front: "2+2?", back: "4", options: ["3", "4", "5"], due: "2026-01-01", srs: "not an object" },
      ],
    });
    const decks = parseDecks(raw);
    expect(decks.Trivia).toEqual([
      { front: "2+2?", back: "4", options: ["3", "4", "5"], due: "2026-01-01" },
    ]);
  });
});

describe("isCloze", () => {
  it("detects the [...] blank placeholder", () => {
    expect(isCloze("The Transformer was introduced in [...].")).toBe(true);
    expect(isCloze("Capital of France?")).toBe(false);
  });
});

describe("quizDeckNames", () => {
  it("only names decks where every card has options", () => {
    const decks = {
      Quiz: [{ front: "a", back: "b", options: ["b", "c"] }],
      Mixed: [
        { front: "a", back: "b", options: ["b", "c"] },
        { front: "c", back: "d" },
      ],
      Flash: [{ front: "a", back: "b" }],
    };
    expect(quizDeckNames(decks)).toEqual(["Quiz"]);
  });
});

describe("orderAndSlim", () => {
  it("orders overdue cards before today's and before future/new cards", () => {
    const tagged: Tagged[] = [
      { card: { front: "future", back: "b", due: "2099-01-01" }, deck: "D" },
      { card: { front: "overdue", back: "b", due: "2000-01-01" }, deck: "D" },
      { card: { front: "new", back: "b" }, deck: "D" },
    ];
    const slim = orderAndSlim(tagged);
    expect(slim.map((c) => c.front)[0]).toBe("overdue");
    expect(slim.map((c) => c.front).at(-1)).toBe("future");
  });

  it("slims to front/back/deck and keeps options when present", () => {
    const tagged: Tagged[] = [{ card: { front: "a", back: "b", options: ["b", "c"] }, deck: "Quiz" }];
    expect(orderAndSlim(tagged)).toEqual([{ front: "a", back: "b", deck: "Quiz", options: ["b", "c"] }]);
  });
});

describe("slimOf", () => {
  it("tags every card with the given deck name, preserving order", () => {
    const cards = [{ front: "a", back: "1" }, { front: "b", back: "2" }];
    expect(slimOf(cards, "Numbers")).toEqual([
      { front: "a", back: "1", deck: "Numbers" },
      { front: "b", back: "2", deck: "Numbers" },
    ]);
  });
});

describe("saveDecks / loadDecks round trip", () => {
  afterEach(async () => {
    delete process.env.MEMORA_DECKS;
  });

  it("persists and re-reads a deck via a temp MEMORA_DECKS file", async () => {
    const { cleanup } = await withTempDecks({ Seed: [{ front: "x", back: "y" }] });
    const mod = await import("../decks.js");
    const loaded = await mod.loadDecks();
    expect(loaded.Seed).toEqual([{ front: "x", back: "y" }]);

    await mod.saveDecks({ ...loaded, Seed: [{ front: "x", back: "y" }, { front: "p", back: "q" }] });
    const reloaded = await mod.loadDecks();
    expect(reloaded.Seed).toHaveLength(2);

    await cleanup();
  });
});
