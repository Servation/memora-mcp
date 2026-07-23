import { describe, expect, it } from "vitest";
import { schedule, counts, todayISO } from "../scheduling.js";
import type { Card } from "../decks.js";

describe("schedule", () => {
  it("does not count a new card's first miss as a lapse", () => {
    const fresh: Card = { front: "f", back: "b" };
    const missed = schedule(fresh, false);
    expect(missed.srs?.lapses).toBe(0);
    expect(missed.srs?.reps).toBe(1);
  });

  it("increments lapses when a reviewed card is missed again", () => {
    let card: Card = { front: "f", back: "b" };
    card = schedule(card, true); // first review, now in the Review state
    card = schedule(card, false); // forgotten -> this is a lapse
    expect(card.srs?.lapses).toBe(1);
  });

  it("preserves quiz options across a review", () => {
    const quiz: Card = { front: "2+2?", back: "4", options: ["3", "4", "5"] };
    const graded = schedule(quiz, true);
    expect(graded.options).toEqual(["3", "4", "5"]);
  });

  it("sets due to a YYYY-MM-DD date on or after today", () => {
    const graded = schedule({ front: "f", back: "b" }, true);
    expect(graded.due).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(graded.due! >= todayISO()).toBe(true);
  });
});

describe("counts", () => {
  it("counts cards due today or earlier as due, and undue cards as new", () => {
    const today = todayISO();
    const cards: Card[] = [
      { front: "a", back: "1", due: "2000-01-01" }, // overdue -> due
      { front: "b", back: "2", due: today }, // due today -> due
      { front: "c", back: "3", due: "2099-01-01" }, // future -> neither
      { front: "d", back: "4" }, // never reviewed -> new
    ];
    expect(counts(cards)).toEqual({ dueCount: 2, newCount: 1 });
  });
});
