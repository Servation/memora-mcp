/**
 * Server-side card-quality linting. Rules mirror the authoring guidance baked
 * into the create_deck/create_quiz/edit_card tool descriptions (server.ts).
 * Linting only flags issues, it never blocks a save: the calling model sees
 * the flagged cards and reasons in the tool result and can revise + retry in
 * the same conversation (or leave a card as-is if the flag is a false
 * positive, e.g. a genuinely short list).
 */
import type { Card } from "./decks.js";

const MAX_FRONT_LEN = 200;
const YES_NO_FRONT = /^(is|are|was|were|do|does|did|can|could|will|would|should|has|have|had)\b/i;
const YES_NO_ANSWER = /^(yes|no|true|false)$/i;

function normalize(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Reasons a single card's front/back trip Memora's quality rules; [] if clean. */
export function lintCard(card: Card): string[] {
  const reasons: string[] = [];
  const front = card.front.trim();
  const back = card.back.trim();

  if (front.length > MAX_FRONT_LEN) {
    reasons.push(`front is ${front.length} chars, over the ${MAX_FRONT_LEN}-char guideline`);
  }

  if (YES_NO_FRONT.test(front) || YES_NO_ANSWER.test(back)) {
    reasons.push("reads as a yes/no question (guessable at 50/50); rephrase as what/which/why/when");
  }

  // List-style answers are a paragraph-answer smell. Quiz options legitimately
  // list several choices, so this rule only applies to plain flashcards.
  if (!card.options) {
    const items = back.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);
    if (items.length >= 4) {
      reasons.push(`back lists ${items.length} items; split into separate atomic cards`);
    }
  }

  const normBack = normalize(back);
  const normFront = normalize(front);
  if (normBack.length >= 3 && normFront.includes(normBack)) {
    reasons.push("front already contains the back's answer text (leakage)");
  }

  return reasons;
}

export type LintFlag = { front: string; reasons: string[] };

/** Lints a batch of cards, returning only the ones with issues. */
export function lintCards(cards: Card[]): LintFlag[] {
  return cards
    .map((c) => ({ front: c.front, reasons: lintCard(c) }))
    .filter((f) => f.reasons.length > 0);
}
