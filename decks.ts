/**
 * Data model, on-disk storage (editable data/decks.json, mtime-cached), and the
 * result builder that turns cards into a flip-card tool result.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { shuffle, todayISO } from "./scheduling.js";
import type { LintFlag } from "./lint.js";

/** Full FSRS card state (ts-fsrs), persisted so reviews can be reconstructed. */
export type FsrsState = {
  due: string;
  stability: number;
  difficulty: number;
  elapsed_days: number;
  scheduled_days: number;
  reps: number;
  lapses: number;
  learning_steps: number;
  state: number;
  last_review?: string;
};

export type Card = {
  front: string; // flashcard front, or quiz question
  back: string; // flashcard back, or the correct answer (one of options)
  options?: string[]; // present = a multiple-choice question
  due?: string; // YYYY-MM-DD next-due date (derived from FSRS), for ordering + due_today
  srs?: FsrsState; // FSRS scheduling state (absent = never reviewed)
};
export type DeckMap = Record<string, Card[]>;
/** A card slimmed for the UI, tagged with its source deck (for grade/edit/delete routing). */
export type SlimCard = { front: string; back: string; deck: string; options?: string[] };
/** A card paired with its source deck, for assembling (possibly multi-deck) sessions. */
export type Tagged = { card: Card; deck: string };

// Resolve project paths whether running from source (tsx) or compiled (dist/decks.js).
const fromSource = import.meta.filename.endsWith(".ts");
const PROJECT_ROOT = fromSource ? import.meta.dirname : path.join(import.meta.dirname, "..");
export const DIST_DIR = fromSource ? path.join(import.meta.dirname, "dist") : import.meta.dirname;

// Where the editable deck file lives:
//  - MEMORA_DECKS env override always wins.
//  - From source (cloned repo via tsx): the repo's data/decks.json, for dev.
//  - Installed (compiled, e.g. via npx): a per-user file under the home dir, so
//    we never write into the read-only package directory in node_modules.
const DECKS_PATH = process.env.MEMORA_DECKS
  ? path.resolve(process.env.MEMORA_DECKS)
  : fromSource
    ? path.join(PROJECT_ROOT, "data", "decks.json")
    : path.join(os.homedir(), ".memora", "decks.json");

// Bundled starter decks. Used read-only when the user file does not exist yet;
// the first write (create/grade) seeds the real user file from the current set.
const SAMPLE_PATH = path.join(PROJECT_ROOT, "data", "decks.sample.json");

/** Used only if data/decks.json is missing or invalid. */
const FALLBACK_DECKS: DeckMap = {
  "Countries & Capitals": [
    { front: "Capital of France?", back: "Paris" },
    { front: "Capital of Japan?", back: "Tokyo" },
  ],
};

function toCard(c: unknown): Card | null {
  if (!c || typeof c !== "object") return null;
  const o = c as Record<string, unknown>;
  if (typeof o.front !== "string" || typeof o.back !== "string") return null;
  const card: Card = { front: o.front, back: o.back };
  if (typeof o.due === "string") card.due = o.due;
  if (o.srs && typeof o.srs === "object" && typeof (o.srs as { stability?: unknown }).stability === "number") {
    card.srs = o.srs as FsrsState;
  }
  if (Array.isArray(o.options) && o.options.length > 0 && o.options.every((x) => typeof x === "string")) {
    card.options = o.options as string[];
  }
  return card;
}

/** Parse + validate the deck map, dropping malformed decks/cards. */
export function parseDecks(raw: string): DeckMap {
  const data = JSON.parse(raw) as Record<string, unknown[]>;
  const out: DeckMap = {};
  for (const [name, cards] of Object.entries(data)) {
    if (Array.isArray(cards)) {
      const cleaned = cards.map(toCard).filter((c): c is Card => c !== null);
      if (cleaned.length) out[name] = cleaned;
    }
  }
  return Object.keys(out).length ? out : FALLBACK_DECKS;
}

export function loadDecksSync(): DeckMap {
  try {
    return parseDecks(readFileSync(DECKS_PATH, "utf-8"));
  } catch {
    try {
      return parseDecks(readFileSync(SAMPLE_PATH, "utf-8"));
    } catch {
      return FALLBACK_DECKS;
    }
  }
}

let decksCache: { mtimeMs: number; decks: DeckMap } | null = null;

export async function loadDecks(): Promise<DeckMap> {
  try {
    const { mtimeMs } = await fs.stat(DECKS_PATH);
    if (decksCache && decksCache.mtimeMs === mtimeMs) return decksCache.decks;
    const decks = parseDecks(await fs.readFile(DECKS_PATH, "utf-8"));
    decksCache = { mtimeMs, decks };
    return decks;
  } catch {
    // No user file yet: fall back to the bundled sample (read-only), then the
    // built-in default. The first write seeds the user file from this set.
    try {
      return parseDecks(await fs.readFile(SAMPLE_PATH, "utf-8"));
    } catch {
      return FALLBACK_DECKS;
    }
  }
}

/** Write decks atomically (temp + rename) so concurrent reads never see a partial file. */
export async function saveDecks(decks: DeckMap): Promise<void> {
  await fs.mkdir(path.dirname(DECKS_PATH), { recursive: true }); // user dir may not exist yet
  const tmp = DECKS_PATH + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(decks, null, 2) + "\n", "utf-8");
  await fs.rename(tmp, DECKS_PATH);
  decksCache = null;
}

/** Order due/overdue/new first, shuffle within each due-date tier, slim to {front,back,deck}. */
export function orderAndSlim(tagged: Tagged[]): SlimCard[] {
  const today = todayISO();
  const tiers = new Map<string, Tagged[]>();
  for (const t of tagged) {
    const key = t.card.due ?? today;
    const tier = tiers.get(key);
    if (tier) tier.push(t);
    else tiers.set(key, [t]);
  }
  const ordered: Tagged[] = [];
  for (const key of [...tiers.keys()].sort()) ordered.push(...shuffle(tiers.get(key)!));
  return ordered.map((t) => ({
    front: t.card.front,
    back: t.card.back,
    deck: t.deck,
    ...(t.card.options ? { options: t.card.options } : {}),
  }));
}

/** Slim a single deck's cards (all from one deck), keeping order. */
export function slimOf(cards: Card[], deck: string): SlimCard[] {
  return cards.map((c) => ({ front: c.front, back: c.back, deck, ...(c.options ? { options: c.options } : {}) }));
}

/** Names of decks that are multiple-choice quizzes (every card carries options). */
export function quizDeckNames(decks: DeckMap): string[] {
  return Object.keys(decks).filter((n) => decks[n].length > 0 && decks[n].every((c) => !!c.options?.length));
}

/** A cloze (fill-in-the-blank) card: its front carries the "[...]" blank placeholder. */
export function isCloze(front: string): boolean {
  return front.includes("[...]");
}

export function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

/** A leech (repeatedly forgotten card, see scheduling.ts isLeech) tagged with its deck. */
export type LeechRow = { deck: string; front: string; lapses: number };

export type DeckResultOptions = {
  note?: string;
  dueCount: number;
  newCount: number;
  quizDecks?: string[];
  /** Cards that tripped a quality rule (see lint.ts). Saved regardless; surfaced for revision. */
  lint?: LintFlag[];
  /** Cards in scope that are leeches; surfaced as a nudge toward refine_card. */
  leeches?: LeechRow[];
  /** Cards left out of `slim` by a session-size cap (see study/review_deck's `limit`). */
  remaining?: number;
};

/** Build the tool result that renders a (possibly multi-deck) session in the flip-card UI. */
export function deckResult(
  title: string,
  slim: SlimCard[],
  names: string[],
  opts: DeckResultOptions,
): CallToolResult {
  const { note, dueCount, newCount, quizDecks = [], lint = [], leeches = [], remaining = 0 } = opts;
  const lintText = lint.length
    ? `\n\nCard-quality flags (saved anyway; consider edit_card or refine_card):\n` +
      lint.map((f) => `- "${truncate(f.front, 60)}": ${f.reasons.join("; ")}`).join("\n")
    : "";
  const leechText = leeches.length
    ? `\n\nStruggling cards (3+ lapses); consider refine_card to split or rewrite them:\n` +
      leeches.map((l) => `- "${truncate(l.front, 60)}" (${l.lapses} lapses)`).join("\n")
    : "";
  const remainingText =
    remaining > 0
      ? `\n\n(Showing ${slim.length} of ${slim.length + remaining} cards; call again with a higher ` +
        `limit, or finish this session first to see the rest.)`
      : "";
  const text =
    (note ? note + "\n\n" : "") +
    `Deck: ${title} (${slim.length} cards; ${dueCount} due, ${newCount} new)\n` +
    slim.map((c, i) => `${i + 1}. ${c.front}  ->  ${c.back}`).join("\n") +
    `\n\nAvailable decks: ${names.join(", ")}` +
    lintText +
    leechText +
    remainingText;
  return {
    content: [{ type: "text", text }],
    structuredContent: {
      deck: title,
      count: slim.length,
      cards: slim,
      availableDecks: names,
      dueCount,
      newCount,
      quizDecks,
      ...(lint.length ? { lintFlags: lint } : {}),
      ...(leeches.length ? { leeches } : {}),
      ...(remaining > 0 ? { remainingCount: remaining } : {}),
    },
  };
}
