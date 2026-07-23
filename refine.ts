/**
 * Pure card-replacement logic for apply_refinement (server.ts). Kept separate
 * from the tool handler so it's testable without spinning up the MCP server.
 */
import type { Card } from "./decks.js";

/**
 * Replaces the card identified by `front` with `newCards`, in the original
 * card's position. The first replacement inherits the original's scheduling
 * state (due/srs): for a "rewrite" (exactly one replacement) that keeps its
 * review history; for a "split" the rest start as new, unreviewed cards,
 * since one card's stability/difficulty estimate doesn't transfer to several.
 *
 * Returns null if no card in `cards` currently has that front.
 */
export function applyRefinement(
  cards: Card[],
  front: string,
  newCards: { front: string; back: string }[],
): Card[] | null {
  const idx = cards.findIndex((c) => c.front === front);
  if (idx < 0) return null;
  const original = cards[idx];
  const replacements: Card[] = newCards.map((c, i) => {
    const card: Card = { front: c.front, back: c.back };
    if (i === 0) {
      if (original.due) card.due = original.due;
      if (original.srs) card.srs = original.srs;
    }
    return card;
  });
  return [...cards.slice(0, idx), ...replacements, ...cards.slice(idx + 1)];
}
