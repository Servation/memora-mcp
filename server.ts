/**
 * Memora MCP server: tool + resource wiring.
 *
 * Data model, storage, and the result builder live in decks.ts; FSRS scheduling
 * and ordering live in scheduling.ts. This file just registers the MCP tools and
 * the flip-card UI resource.
 *
 * Deck names use "::" to form a category tree; the `study` tool reviews a whole
 * subtree, merging its decks into one session (each card stays attributed to its
 * source deck so grading/editing routes correctly).
 */
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ReadResourceResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import fs from "node:fs/promises";
import path from "node:path";
import { schedule, counts, leechesOf } from "./scheduling.js";
import {
  type Card,
  type DeckMap,
  type Tagged,
  type LeechRow,
  DIST_DIR,
  loadDecks,
  loadDecksSync,
  saveDecks,
  orderAndSlim,
  slimOf,
  quizDeckNames,
  isCloze,
  deckResult,
  truncate,
} from "./decks.js";
import { lintCard, lintCards } from "./lint.js";
import { applyRefinement } from "./refine.js";
import { withSchemaDialectFix } from "./schema-compat.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

const RESOURCE_URI = "ui://memora/review-deck.html";
const MAX_CARDS = 1000;

/**
 * Fisher-Yates shuffle into a new array. Quiz options need this because the
 * generating model tends to list the correct answer first; without a shuffle
 * that bias is persisted and every question's answer lands in slot one.
 */
function shuffled<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
/** Separator that turns deck names into a category tree (Anki-style). */
const PATH_SEP = "::";

/** Shared structured-output shape for the deck/review tools. */
const DECK_OUTPUT = {
  deck: z.string(),
  count: z.number(),
  cards: z.array(z.object({ front: z.string(), back: z.string(), deck: z.string(), options: z.array(z.string()).optional() })),
  availableDecks: z.array(z.string()),
  dueCount: z.number(),
  newCount: z.number(),
  quizDecks: z.array(z.string()).optional(),
  lintFlags: z.array(z.object({ front: z.string(), reasons: z.array(z.string()) })).optional(),
  leeches: z.array(z.object({ deck: z.string(), front: z.string(), lapses: z.number() })).optional(),
  remainingCount: z.number().optional(),
};

/** Default cap on cards returned in a single study/review session (see the `limit` param). */
const DEFAULT_SESSION_LIMIT = 20;

/** Tags a deck's leeches (see scheduling.ts isLeech) with the deck name, for display. */
function leechRowsOf(deckName: string, cards: Card[]): LeechRow[] {
  return leechesOf(cards).map((c) => ({ deck: deckName, front: c.front, lapses: c.srs?.lapses ?? 0 }));
}

/**
 * Creates the Memora MCP server with all tools and the flip-card UI.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "Memora MCP", version: "0.1.0" });

  // The SDK serializes tool schemas as draft-07, which strict 2020-12-only
  // hosts reject. Relabel the dialect on every outgoing tools/list by wrapping
  // the transport at connect time (covers stdio, HTTP, and test transports).
  const connect = server.connect.bind(server);
  server.connect = (transport: Transport) => connect(withSchemaDialectFix(transport));

  const startupDecks = Object.keys(loadDecksSync());

  // review_deck: review a single deck, due cards first (shuffled within tiers).
  registerAppTool(
    server,
    "review_deck",
    {
      title: "Review Deck",
      description:
        "Return the flashcards of a single Memora deck and display them as an interactive " +
        "flip-card review (due cards first). Available decks: " +
        startupDecks.map((d) => `"${d}"`).join(", ") +
        ". Deck names use \"::\" to form a category tree; use the study tool to review a " +
        "whole category. Decks are read live from data/decks.json. Sessions are capped at " +
        `${DEFAULT_SESSION_LIMIT} cards by default (see limit) so a large deck doesn't dump ` +
        "everything at once; the result reports how many cards remain.",
      inputSchema: {
        deck_name: z
          .string()
          .optional()
          .describe("Deck to review. Omit or pass an unknown name to get the first available deck."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .describe(`Max cards in this session. Default ${DEFAULT_SESSION_LIMIT}.`),
      },
      outputSchema: DECK_OUTPUT,
      _meta: { ui: { resourceUri: RESOURCE_URI } },
    },
    async ({ deck_name, limit }): Promise<CallToolResult> => {
      const decks = await loadDecks();
      const names = Object.keys(decks);
      const name = deck_name && decks[deck_name] ? deck_name : names[0];
      const tagged: Tagged[] = decks[name].map((c) => ({ card: c, deck: name }));
      const { dueCount, newCount } = counts(decks[name]);
      const ordered = orderAndSlim(tagged);
      const cap = limit ?? DEFAULT_SESSION_LIMIT;
      const shown = ordered.slice(0, cap);
      return deckResult(name, shown, names, {
        dueCount,
        newCount,
        quizDecks: quizDeckNames(decks),
        leeches: leechRowsOf(name, decks[name]),
        remaining: ordered.length - shown.length,
      });
    },
  );

  // study: review every card under a category node (path prefix), merged into one session.
  registerAppTool(
    server,
    "study",
    {
      title: "Study Category",
      description:
        "Study every card under a category node of the deck tree. Deck names use \"::\" to " +
        "nest (e.g. \"LLM::Attention\"); studying a node reviews all decks at or under that " +
        "path, merged and shuffled into one session. Omit path to study all decks. Each card " +
        "stays attributed to its source deck. Sessions are capped at " +
        `${DEFAULT_SESSION_LIMIT} cards by default (see limit) so a big category doesn't dump ` +
        "everything at once; the result reports how many cards remain.",
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe("Category path, e.g. \"LLM\" or \"LLM::Attention\". Omit to study all decks."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .describe(`Max cards in this session. Default ${DEFAULT_SESSION_LIMIT}.`),
      },
      outputSchema: DECK_OUTPUT,
      _meta: { ui: { resourceUri: RESOURCE_URI } },
    },
    async ({ path: nodePath, limit }): Promise<CallToolResult> => {
      const decks = await loadDecks();
      const names = Object.keys(decks);
      const prefix = (nodePath ?? "").trim();
      const matched = prefix
        ? names.filter((n) => n === prefix || n.startsWith(prefix + PATH_SEP))
        : names;
      if (!matched.length) {
        return { isError: true, content: [{ type: "text", text: `No decks at or under "${prefix}".` }] };
      }
      const tagged: Tagged[] = matched.flatMap((n) => decks[n].map((c) => ({ card: c, deck: n })));
      const all: Card[] = matched.flatMap((n) => decks[n]);
      const { dueCount, newCount } = counts(all);
      const title = prefix
        ? `${prefix} (${matched.length} deck${matched.length > 1 ? "s" : ""})`
        : `All decks (${matched.length})`;
      const ordered = orderAndSlim(tagged);
      const cap = limit ?? DEFAULT_SESSION_LIMIT;
      const shown = ordered.slice(0, cap);
      return deckResult(title, shown, names, {
        dueCount,
        newCount,
        quizDecks: quizDeckNames(decks),
        leeches: matched.flatMap((n) => leechRowsOf(n, decks[n])),
        remaining: ordered.length - shown.length,
      });
    },
  );

  // create_deck: Claude generates cards; persist (text-only). "::" in the name nests it.
  server.registerTool(
    "create_deck",
    {
      title: "Create Deck",
      description:
        "Create (or extend) a flashcard deck from cards you generate based on the user's " +
        "request or the current conversation. Returns a text summary; it does not open the " +
        "flip-card review UI (call review_deck or study when the user wants to review). Use " +
        "\"::\" in deck_name to nest under a category (e.g. \"LLM::Attention\"). The deck " +
        "persists to data/decks.json.\n\n" +
        "Follow Memora's card-quality rules (based on Wozniak's '20 Rules of Formulating " +
        "Knowledge'). The front is the prompt/question, the back is the answer:\n" +
        "1. Minimum information (atomic): each card tests exactly one fact or concept. Split " +
        "complex material into several simple cards; never ask for lists or paragraph answers.\n" +
        "2. Concise answers: the back is ideally 1-5 words (a name, date, term, or single " +
        "concept), never a sentence or paragraph.\n" +
        "3. Active recall: make the front a specific question (not 'Explain X'), or a cloze " +
        "deletion: write the blank as \"[...]\" in the front and the hidden term as the back " +
        "(e.g. front \"The Transformer was introduced in [...].\", back \"2017\").\n" +
        "4. Unambiguous: each front must point to exactly one correct answer.\n" +
        "5. No answer leakage: the front must not already contain or paraphrase the back's " +
        "text; if answering the front is possible without recalling anything, rewrite it.\n" +
        "6. Not yes/no: avoid true/false-shaped fronts (\"Is X...?\", \"Does X...?\"); ask " +
        "what/which/why/when instead so the answer can't be guessed at 50/50.\n" +
        "7. Prefer application over definition: where the material supports it, phrase the " +
        "front as a scenario or reasoning question (\"When would you use X over Y?\", \"Why " +
        "does X happen?\", \"What breaks if you skip X?\") rather than a bare \"What is X?\" " +
        "Plain definition/cloze cards are still right for atomic facts with no natural " +
        "application framing (names, dates, single terms).\n\n" +
        "Set reverse=true to also add the back->front version of each non-cloze card. This is " +
        "most useful for vocabulary and term/definition pairs where both directions are worth " +
        "drilling; skip it for application-style cards where the reverse direction wouldn't " +
        "make sense as its own question.",
      inputSchema: {
        deck_name: z.string().describe("Name for the deck to create or add to (\"::\" nests it)."),
        cards: z
          .array(z.object({ front: z.string(), back: z.string() }))
          .describe("Flashcards generated from the user's request or the conversation."),
        append: z
          .boolean()
          .optional()
          .describe("If true and the deck already exists, append to it; otherwise replace/create."),
        reverse: z
          .boolean()
          .optional()
          .describe("If true, also add the reverse (back -> front) of each non-cloze card."),
      },
      outputSchema: DECK_OUTPUT,
    },
    async ({ deck_name, cards, append, reverse }): Promise<CallToolResult> => {
      const clean: Card[] = (cards ?? [])
        .filter((c) => c && typeof c.front === "string" && typeof c.back === "string")
        .map((c) => ({ front: c.front.trim(), back: c.back.trim() }))
        .filter((c) => c.front && c.back)
        .slice(0, MAX_CARDS);

      if (!deck_name?.trim() || clean.length === 0) {
        return {
          isError: true,
          content: [{ type: "text", text: "Provide a deck_name and at least one {front, back} card." }],
        };
      }

      // reverse: drill each pair both ways. Skip cloze cards (a "[...]" front has no
      // sensible inverse) and degenerate front===back pairs.
      const prepared: Card[] = reverse
        ? clean.flatMap((c) =>
            isCloze(c.front) || c.front === c.back ? [c] : [c, { front: c.back, back: c.front }],
          )
        : clean;

      const decks = await loadDecks();
      const existing = decks[deck_name] ?? [];
      const merged = (append ? [...existing, ...prepared] : prepared).slice(0, MAX_CARDS);
      const updated: DeckMap = { ...decks, [deck_name]: merged };
      await saveDecks(updated);

      const names = Object.keys(updated);
      const { dueCount, newCount } = counts(merged);
      const note = `Saved deck "${deck_name}" with ${merged.length} card(s).`;
      return deckResult(deck_name, slimOf(merged, deck_name), names, {
        note,
        dueCount,
        newCount,
        quizDecks: quizDeckNames(updated),
        lint: lintCards(prepared),
      });
    },
  );

  // create_quiz: Claude generates multiple-choice questions; persist (text-only).
  server.registerTool(
    "create_quiz",
    {
      title: "Create Quiz",
      description:
        "Create (or extend) a multiple-choice quiz deck from questions you generate based on " +
        "the user's request or the conversation. Returns a text summary; it does not open the " +
        "flip-card review UI (call review_deck or study when the user wants to review). Use " +
        "\"::\" in deck_name to nest under a category. Persists to data/decks.json and is " +
        "reviewed like flashcards with spaced repetition.\n\n" +
        "Follow the same card-quality rules as create_deck, adapted for multiple choice:\n" +
        "1. Atomic: each question tests exactly one fact or concept.\n" +
        "2. No leakage: the question stem must not already contain or paraphrase the answer.\n" +
        "3. Not yes/no: avoid true/false-shaped stems; ask what/which/why/when instead.\n" +
        "4. Prefer application phrasing (\"Which approach would you use when...\", \"Why does " +
        "X fail when...\") over bare definitions, where the material supports it.\n" +
        "5. 3 to 4 concise options with exactly ONE correct answer and plausible (not " +
        "obviously wrong, and never \"all/none of the above\") distractors. The answer must " +
        "match one of the options exactly.",
      inputSchema: {
        deck_name: z.string().describe("Name for the quiz deck to create or add to (\"::\" nests it)."),
        questions: z
          .array(
            z.object({
              question: z.string(),
              options: z.array(z.string()).min(2),
              answer: z.string().describe("The correct option (must match one of options exactly)."),
            }),
          )
          .describe("Multiple-choice questions you generate."),
        append: z.boolean().optional().describe("If true and the deck exists, append; otherwise replace/create."),
      },
      outputSchema: DECK_OUTPUT,
    },
    async ({ deck_name, questions, append }): Promise<CallToolResult> => {
      const clean: Card[] = (questions ?? [])
        .map((q) => ({
          question: typeof q.question === "string" ? q.question.trim() : "",
          options: (q.options ?? []).map((o) => (typeof o === "string" ? o.trim() : "")).filter(Boolean),
          answer: typeof q.answer === "string" ? q.answer.trim() : "",
        }))
        .filter((q) => q.question && q.answer && q.options.length >= 2 && q.options.includes(q.answer))
        .map((q) => ({ front: q.question, back: q.answer, options: shuffled(q.options) }))
        .slice(0, MAX_CARDS);

      if (!deck_name?.trim() || clean.length === 0) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Provide a deck_name and at least one question with 2+ options and an answer that matches one option exactly.",
            },
          ],
        };
      }

      const decks = await loadDecks();
      const existing = decks[deck_name] ?? [];
      const merged = (append ? [...existing, ...clean] : clean).slice(0, MAX_CARDS);
      const updated: DeckMap = { ...decks, [deck_name]: merged };
      await saveDecks(updated);

      const names = Object.keys(updated);
      const { dueCount, newCount } = counts(merged);
      const note = `Saved quiz "${deck_name}" with ${merged.length} question(s).`;
      return deckResult(deck_name, slimOf(merged, deck_name), names, {
        note,
        dueCount,
        newCount,
        quizDecks: quizDeckNames(updated),
        lint: lintCards(clean),
      });
    },
  );

  // grade_card: app-only. The UI calls this to persist an FSRS review result.
  registerAppTool(
    server,
    "grade_card",
    {
      title: "Grade Card",
      description:
        "Record a spaced-repetition review result for a single card and update its FSRS " +
        "schedule in data/decks.json. Called by the flip-card UI; not for direct model use.",
      inputSchema: {
        deck_name: z.string().describe("Deck the card belongs to."),
        front: z.string().describe("The card's front text (identifies the card)."),
        correct: z.boolean().describe("Whether the user got the card right."),
      },
      _meta: { ui: { resourceUri: RESOURCE_URI, visibility: ["app"] } },
    },
    async ({ deck_name, front, correct }): Promise<CallToolResult> => {
      const decks = await loadDecks();
      const cards = decks[deck_name];
      if (!cards) {
        return { isError: true, content: [{ type: "text", text: `Deck "${deck_name}" not found.` }] };
      }
      const idx = cards.findIndex((c) => c.front === front);
      if (idx < 0) {
        return { isError: true, content: [{ type: "text", text: `Card not found in "${deck_name}".` }] };
      }
      const updated = schedule(cards[idx], correct);
      const newCards = cards.slice();
      newCards[idx] = updated;
      await saveDecks({ ...decks, [deck_name]: newCards });
      return {
        content: [
          {
            type: "text",
            text: `Scheduled "${front}" -> due ${updated.due} (reps ${updated.srs?.reps ?? 0}, ${updated.srs?.scheduled_days ?? 0}d).`,
          },
        ],
      };
    },
  );

  // edit_card: change a card's front and/or back (identified by its current front).
  server.registerTool(
    "edit_card",
    {
      title: "Edit Card",
      description:
        "Edit a card's front and/or back in a deck, identified by its current front text. " +
        "Returns a text summary; it does not open the flip-card review UI (call review_deck " +
        "or study when the user wants to review). Keep edits within Memora's card-quality " +
        "rules: atomic (one fact per card), concise 1-5 word answers, unambiguous, no answer " +
        "leakage in the front, not phrased as yes/no, and prefer application phrasing (\"when " +
        "would you use X over Y\", \"why does X happen\") over pure definitions where it fits. " +
        "If the result flags the edited card with a lint reason, address that reason.",
      inputSchema: {
        deck_name: z.string().describe("Deck the card belongs to."),
        front: z.string().describe("The card's CURRENT front text (identifies the card to edit)."),
        new_front: z.string().optional().describe("New front text. Omit to keep the current front."),
        new_back: z.string().optional().describe("New back text. Omit to keep the current back."),
      },
      outputSchema: DECK_OUTPUT,
    },
    async ({ deck_name, front, new_front, new_back }): Promise<CallToolResult> => {
      const decks = await loadDecks();
      const cards = decks[deck_name];
      if (!cards) {
        return { isError: true, content: [{ type: "text", text: `Deck "${deck_name}" not found.` }] };
      }
      const idx = cards.findIndex((c) => c.front === front);
      if (idx < 0) {
        return { isError: true, content: [{ type: "text", text: `Card not found in "${deck_name}".` }] };
      }
      const nf = new_front?.trim();
      const nb = new_back?.trim();
      if (!nf && !nb) {
        return { isError: true, content: [{ type: "text", text: "Provide new_front and/or new_back." }] };
      }
      const updated: Card = { ...cards[idx], ...(nf ? { front: nf } : {}), ...(nb ? { back: nb } : {}) };
      const newCards = cards.slice();
      newCards[idx] = updated;
      await saveDecks({ ...decks, [deck_name]: newCards });

      const names = Object.keys(decks);
      const { dueCount, newCount } = counts(newCards);
      return deckResult(deck_name, slimOf(newCards, deck_name), names, {
        note: `Updated a card in "${deck_name}".`,
        dueCount,
        newCount,
        quizDecks: quizDeckNames(decks),
        lint: lintCards([updated]),
      });
    },
  );

  // refine_card: read-only. Returns a card + drafting instructions; the calling model
  // drafts the replacement(s) and the user approves before apply_refinement persists them.
  server.registerTool(
    "refine_card",
    {
      title: "Refine Card",
      description:
        "Get a card ready to split into atomic pieces or rewrite to test understanding " +
        "instead of recognition. Returns the source card, any card-quality lint flags on it, " +
        "and drafting instructions. This tool does NOT modify the deck and does NOT draft " +
        "cards itself: you draft the replacement(s) following Memora's card-quality rules, " +
        "show them to the user for approval, then call apply_refinement to persist. Never call " +
        "apply_refinement without the user's explicit approval of the exact cards shown.",
      inputSchema: {
        deck_name: z.string().describe("Deck the card belongs to."),
        front: z.string().describe("The card's current front text (identifies the card)."),
        mode: z
          .enum(["split", "rewrite"])
          .describe(
            "\"split\": break this card into 2-4 atomic cards, one fact each. \"rewrite\": " +
              "replace with exactly 1 card that tests application/reasoning instead of bare recognition.",
          ),
      },
      outputSchema: {
        deck: z.string(),
        front: z.string(),
        back: z.string(),
        mode: z.enum(["split", "rewrite"]),
        lintReasons: z.array(z.string()),
      },
    },
    async ({ deck_name, front, mode }): Promise<CallToolResult> => {
      const decks = await loadDecks();
      const cards = decks[deck_name];
      if (!cards) {
        return { isError: true, content: [{ type: "text", text: `Deck "${deck_name}" not found.` }] };
      }
      const card = cards.find((c) => c.front === front);
      if (!card) {
        return { isError: true, content: [{ type: "text", text: `Card not found in "${deck_name}".` }] };
      }
      const lintReasons = lintCard(card);
      const instructions =
        mode === "split"
          ? "Draft 2-4 atomic replacement cards, each testing exactly one fact from this card."
          : "Draft exactly 1 replacement card that tests understanding (application/reasoning) rather than recognition of the same fact.";
      const text =
        `Card in "${deck_name}":\n` +
        `Front: ${card.front}\n` +
        `Back: ${card.back}\n` +
        (lintReasons.length ? `Lint flags: ${lintReasons.join("; ")}\n` : "") +
        `\n${instructions} Follow Memora's card-quality rules (atomic, no leakage, not ` +
        `yes/no, prefer application phrasing, concise answers).\n\n` +
        `This tool does not modify anything. Show your proposed card(s) to the user; only ` +
        `after they approve, call apply_refinement with deck_name, front (this card's current ` +
        `front, unchanged, to identify it), new_cards (the approved {front, back} pairs), and ` +
        `user_approved=true.`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { deck: deck_name, front: card.front, back: card.back, mode, lintReasons },
      };
    },
  );

  // apply_refinement: the only mutating half of the refine flow. Requires explicit approval.
  server.registerTool(
    "apply_refinement",
    {
      title: "Apply Refinement",
      description:
        "Persist replacement card(s) for a card previously returned by refine_card. Returns a " +
        "text summary; it does not open the flip-card review UI (call review_deck or study " +
        "when the user wants to review). Only call this after showing the proposed cards to " +
        "the user and getting their explicit approval; user_approved must be true to confirm " +
        "that happened (the call is refused otherwise). Replaces the identified card, at its " +
        "position, with 1-5 new_cards. The first new card inherits the original's review " +
        "schedule (a rewrite's single card keeps it fully; a split's other siblings start as " +
        "new, unreviewed cards). The new cards are linted and any flags are reported, same as " +
        "create_deck.",
      inputSchema: {
        deck_name: z.string().describe("Deck the card belongs to."),
        front: z.string().describe("The ORIGINAL card's front text (identifies the card to replace)."),
        new_cards: z
          .array(z.object({ front: z.string(), back: z.string() }))
          .min(1)
          .max(5)
          .describe("1-5 replacement cards, already shown to and approved by the user."),
        user_approved: z
          .boolean()
          .describe("Must be true: confirms the user has seen and approved these exact replacement cards."),
      },
      outputSchema: DECK_OUTPUT,
    },
    async ({ deck_name, front, new_cards, user_approved }): Promise<CallToolResult> => {
      if (!user_approved) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Show the proposed replacement card(s) to the user and get their approval before calling apply_refinement.",
            },
          ],
        };
      }
      const clean = (new_cards ?? [])
        .filter((c) => c && typeof c.front === "string" && typeof c.back === "string")
        .map((c) => ({ front: c.front.trim(), back: c.back.trim() }))
        .filter((c) => c.front && c.back);
      if (!clean.length) {
        return { isError: true, content: [{ type: "text", text: "Provide 1-5 {front, back} replacement cards." }] };
      }
      const decks = await loadDecks();
      const cards = decks[deck_name];
      if (!cards) {
        return { isError: true, content: [{ type: "text", text: `Deck "${deck_name}" not found.` }] };
      }
      const replaced = applyRefinement(cards, front, clean);
      if (!replaced) {
        return { isError: true, content: [{ type: "text", text: `Card not found in "${deck_name}".` }] };
      }
      await saveDecks({ ...decks, [deck_name]: replaced });

      const names = Object.keys(decks);
      const { dueCount, newCount } = counts(replaced);
      return deckResult(deck_name, slimOf(replaced, deck_name), names, {
        note: `Replaced 1 card with ${clean.length} in "${deck_name}".`,
        dueCount,
        newCount,
        quizDecks: quizDeckNames(decks),
        lint: lintCards(clean),
      });
    },
  );

  // capture: read-only. Turns freeform text into drafting instructions; the calling
  // model drafts 1-3 cards and the user approves before apply_capture persists them.
  server.registerTool(
    "capture",
    {
      title: "Capture",
      description:
        "Turn something that just burned the user, a bug they lost time to, a fact they got " +
        "wrong, an interview question they missed, a doc snippet that surprised them, into " +
        "flashcards while it's still fresh. Pass the raw text; deck_name may be new or " +
        "existing. This tool does NOT draft or save anything: it returns the text plus " +
        "drafting instructions. Draft 1-3 atomic cards yourself following Memora's " +
        "card-quality rules, show them to the user for approval, then call apply_capture to " +
        "persist. Never call apply_capture without the user's explicit approval.",
      inputSchema: {
        deck_name: z.string().describe("Deck to add the captured card(s) to (created if it doesn't exist)."),
        text: z.string().describe("The freeform text to draft cards from (a bug, a missed question, a snippet)."),
      },
      outputSchema: {
        deck: z.string(),
        text: z.string(),
        deckExists: z.boolean(),
      },
    },
    async ({ deck_name, text }): Promise<CallToolResult> => {
      const trimmed = text?.trim();
      if (!deck_name?.trim() || !trimmed) {
        return { isError: true, content: [{ type: "text", text: "Provide a deck_name and non-empty text to capture." }] };
      }
      const decks = await loadDecks();
      const exists = !!decks[deck_name];
      const responseText =
        `Captured text for "${deck_name}"${exists ? "" : " (new deck; will be created)"}:\n` +
        `"""\n${trimmed}\n"""\n\n` +
        "Draft 1-3 atomic flashcards from this, following Memora's card-quality rules (atomic, " +
        "no leakage, not yes/no, prefer application phrasing, concise 1-5 word answers). This " +
        "tool does not modify anything. Show your proposed card(s) to the user; only after " +
        "they approve, call apply_capture with deck_name, cards (1-3 approved {front, back} " +
        "pairs), and user_approved=true.";
      return {
        content: [{ type: "text", text: responseText }],
        structuredContent: { deck: deck_name, text: trimmed, deckExists: exists },
      };
    },
  );

  // apply_capture: the only mutating half of the capture flow. Requires explicit approval.
  server.registerTool(
    "apply_capture",
    {
      title: "Apply Capture",
      description:
        "Persist card(s) proposed by capture, creating the deck if it doesn't exist yet. " +
        "Returns a text summary; it does not open the flip-card review UI (call review_deck " +
        "or study when the user wants to review). Only call this after showing the proposed " +
        "cards to the user and getting their explicit approval; user_approved must be true " +
        "(refused otherwise). Accepts 1-3 cards, appended to the deck. Cards are linted and " +
        "any flags are reported, same as create_deck.",
      inputSchema: {
        deck_name: z.string().describe("Deck to add the captured card(s) to (created if it doesn't exist)."),
        cards: z
          .array(z.object({ front: z.string(), back: z.string() }))
          .min(1)
          .max(3)
          .describe("1-3 cards drafted from the captured text, already shown to and approved by the user."),
        user_approved: z
          .boolean()
          .describe("Must be true: confirms the user has seen and approved these exact cards."),
      },
      outputSchema: DECK_OUTPUT,
    },
    async ({ deck_name, cards, user_approved }): Promise<CallToolResult> => {
      if (!user_approved) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Show the proposed card(s) to the user and get their approval before calling apply_capture.",
            },
          ],
        };
      }
      const clean: Card[] = (cards ?? [])
        .filter((c) => c && typeof c.front === "string" && typeof c.back === "string")
        .map((c) => ({ front: c.front.trim(), back: c.back.trim() }))
        .filter((c) => c.front && c.back);
      if (!deck_name?.trim() || !clean.length) {
        return { isError: true, content: [{ type: "text", text: "Provide a deck_name and 1-3 {front, back} cards." }] };
      }
      const decks = await loadDecks();
      const existing = decks[deck_name] ?? [];
      const merged = [...existing, ...clean];
      const updated: DeckMap = { ...decks, [deck_name]: merged };
      await saveDecks(updated);

      const names = Object.keys(updated);
      const { dueCount, newCount } = counts(merged);
      return deckResult(deck_name, slimOf(merged, deck_name), names, {
        note: `Captured ${clean.length} card(s) into "${deck_name}".`,
        dueCount,
        newCount,
        quizDecks: quizDeckNames(updated),
        lint: lintCards(clean),
      });
    },
  );

  // rename_deck: rename a deck (also moves it in the tree), preserving cards + schedules.
  server.registerTool(
    "rename_deck",
    {
      title: "Rename Deck",
      description:
        "Rename a deck, preserving its cards and schedules. Use \"::\" in the new name to move " +
        "it under a category. Fails if a deck with the new name already exists. Returns a text " +
        "summary; it does not open the flip-card review UI (call review_deck or study when the " +
        "user wants to review).",
      inputSchema: {
        deck_name: z.string().describe("Current deck name."),
        new_name: z.string().describe("New deck name (\"::\" nests it under a category)."),
      },
      outputSchema: DECK_OUTPUT,
    },
    async ({ deck_name, new_name }): Promise<CallToolResult> => {
      const decks = await loadDecks();
      if (!decks[deck_name]) {
        return { isError: true, content: [{ type: "text", text: `Deck "${deck_name}" not found.` }] };
      }
      const newName = new_name.trim();
      if (!newName) {
        return { isError: true, content: [{ type: "text", text: "Provide a non-empty new_name." }] };
      }
      if (newName !== deck_name && decks[newName]) {
        return { isError: true, content: [{ type: "text", text: `A deck named "${newName}" already exists.` }] };
      }
      const renamed: DeckMap = {};
      for (const [k, v] of Object.entries(decks)) renamed[k === deck_name ? newName : k] = v;
      await saveDecks(renamed);

      const names = Object.keys(renamed);
      const cards = renamed[newName];
      const { dueCount, newCount } = counts(cards);
      return deckResult(newName, slimOf(cards, newName), names, {
        note: `Renamed "${deck_name}" to "${newName}".`,
        dueCount,
        newCount,
        quizDecks: quizDeckNames(renamed),
      });
    },
  );

  // delete_card: remove a single card. Refuses to empty a deck.
  server.registerTool(
    "delete_card",
    {
      title: "Delete Card",
      description:
        "Delete a single card from a deck, identified by its front text. Refuses to delete a " +
        "deck's last card (delete the deck instead). Returns a text summary; it does not open " +
        "the flip-card review UI (call review_deck or study when the user wants to review).",
      inputSchema: {
        deck_name: z.string().describe("Deck the card belongs to."),
        front: z.string().describe("The card's front text (identifies the card)."),
      },
      outputSchema: DECK_OUTPUT,
    },
    async ({ deck_name, front }): Promise<CallToolResult> => {
      const decks = await loadDecks();
      const cards = decks[deck_name];
      if (!cards) {
        return { isError: true, content: [{ type: "text", text: `Deck "${deck_name}" not found.` }] };
      }
      const idx = cards.findIndex((c) => c.front === front);
      if (idx < 0) {
        return { isError: true, content: [{ type: "text", text: `Card not found in "${deck_name}".` }] };
      }
      if (cards.length <= 1) {
        return {
          isError: true,
          content: [{ type: "text", text: `Cannot delete the only card in "${deck_name}"; delete the deck instead.` }],
        };
      }
      const newCards = cards.filter((_, i) => i !== idx);
      await saveDecks({ ...decks, [deck_name]: newCards });

      const names = Object.keys(decks);
      const { dueCount, newCount } = counts(newCards);
      return deckResult(deck_name, slimOf(newCards, deck_name), names, {
        note: `Deleted a card from "${deck_name}".`,
        dueCount,
        newCount,
        quizDecks: quizDeckNames(decks),
      });
    },
  );

  // delete_deck: remove a whole deck (text-only). Refuses the last deck.
  server.registerTool(
    "delete_deck",
    {
      title: "Delete Deck",
      description: "Delete a deck and all its cards. Refuses to delete the only remaining deck.",
      inputSchema: {
        deck_name: z.string().describe("Deck to delete."),
      },
    },
    async ({ deck_name }): Promise<CallToolResult> => {
      const decks = await loadDecks();
      if (!decks[deck_name]) {
        return { isError: true, content: [{ type: "text", text: `Deck "${deck_name}" not found.` }] };
      }
      const names = Object.keys(decks);
      if (names.length <= 1) {
        return { isError: true, content: [{ type: "text", text: "Cannot delete the only remaining deck." }] };
      }
      const count = decks[deck_name].length;
      const rest: DeckMap = { ...decks };
      delete rest[deck_name];
      await saveDecks(rest);
      return {
        content: [
          {
            type: "text",
            text: `Deleted deck "${deck_name}" (${count} cards). Remaining decks: ${Object.keys(rest).join(", ")}.`,
          },
        ],
      };
    },
  );

  // due_today: cross-deck summary of what is due now (pull-based; call it to see it).
  server.registerTool(
    "due_today",
    {
      title: "Due Today",
      description:
        "Summarize what is due to review right now across all decks: per-deck and total " +
        "due/new counts, plus any struggling cards (3+ lapses) worth refining. Pull-based " +
        "(call it to see the summary); it does not appear on its own.",
      inputSchema: {},
      outputSchema: {
        date: z.string(),
        totalDue: z.number(),
        totalNew: z.number(),
        decks: z.array(z.object({ deck: z.string(), dueCount: z.number(), newCount: z.number() })),
        leeches: z.array(z.object({ deck: z.string(), front: z.string(), lapses: z.number() })),
      },
    },
    async (): Promise<CallToolResult> => {
      const decks = await loadDecks();
      const today = new Date().toISOString().slice(0, 10);
      const rows = Object.entries(decks).map(([name, cards]) => ({
        deck: name,
        dueCount: cards.filter((c) => c.due && c.due <= today).length,
        newCount: cards.filter((c) => !c.due).length,
      }));
      const totalDue = rows.reduce((a, r) => a + r.dueCount, 0);
      const totalNew = rows.reduce((a, r) => a + r.newCount, 0);
      const leeches: LeechRow[] = Object.entries(decks).flatMap(([name, cards]) => leechRowsOf(name, cards));
      const lines = rows
        .filter((r) => r.dueCount > 0 || r.newCount > 0)
        .map((r) => `- ${r.deck}: ${r.dueCount} due, ${r.newCount} new`);
      const shownLeeches = leeches.slice(0, 10);
      const leechText = leeches.length
        ? `\n\nStruggling cards (3+ lapses); consider refine_card to split or rewrite them:\n` +
          shownLeeches.map((l) => `- [${l.deck}] "${truncate(l.front, 60)}" (${l.lapses} lapses)`).join("\n") +
          (leeches.length > shownLeeches.length ? `\n+ ${leeches.length - shownLeeches.length} more` : "")
        : "";
      const text =
        `Due today (${today}):\n` +
        (lines.length ? lines.join("\n") : "- nothing due or new") +
        `\n\nTotal: ${totalDue} due, ${totalNew} new across ${rows.length} decks.` +
        leechText;
      return {
        content: [{ type: "text", text }],
        structuredContent: { date: today, totalDue, totalNew, decks: rows, leeches },
      };
    },
  );

  // Resource: the bundled flip-card HTML/JS the host renders in a sandboxed iframe.
  registerAppResource(
    server,
    "Memora Flip Cards",
    RESOURCE_URI,
    { mimeType: RESOURCE_MIME_TYPE },
    async (): Promise<ReadResourceResult> => {
      const html = await fs.readFile(path.join(DIST_DIR, "mcp-app.html"), "utf-8");
      return {
        contents: [{ uri: RESOURCE_URI, mimeType: RESOURCE_MIME_TYPE, text: html }],
      };
    },
  );

  return server;
}
