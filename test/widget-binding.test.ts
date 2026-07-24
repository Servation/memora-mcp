/**
 * Guards which tools open the flip-card widget. A tool renders the UI in the
 * host iff its `_meta` carries a UI resource URI (ui.resourceUri, or the legacy
 * ui/resourceUri key). Only the explicit "show me" tools (review_deck, study)
 * should; every mutation tool must be text-only so agent-driven edits/creates
 * don't pop the widget on each call.
 */
import { afterEach, describe, expect, it } from "vitest";
import { withTempDecks, connectClient } from "./helpers.js";

type ToolMeta = { ui?: { resourceUri?: string }; "ui/resourceUri"?: string } | undefined;

function bindsWidget(meta: ToolMeta): boolean {
  return !!(meta?.ui?.resourceUri || meta?.["ui/resourceUri"]);
}

const WIDGET_TOOLS = ["review_deck", "study"];
const TEXT_ONLY_MUTATIONS = [
  "create_deck",
  "create_quiz",
  "edit_card",
  "delete_card",
  "rename_deck",
  "apply_refinement",
  "apply_capture",
];

describe("flip-card widget binding", () => {
  afterEach(async () => {
    delete process.env.MEMORA_DECKS;
  });

  it("review_deck and study open the widget; mutation tools don't", async () => {
    const { cleanup } = await withTempDecks({ Seed: [{ front: "x", back: "y" }] });
    const { createServer } = await import("../server.js");
    const client = await connectClient(createServer());
    const { tools } = await client.listTools();
    const metaOf = (name: string) => tools.find((t) => t.name === name)?._meta as ToolMeta;

    for (const name of WIDGET_TOOLS) {
      expect(tools.find((t) => t.name === name), `${name} should be registered`).toBeTruthy();
      expect(bindsWidget(metaOf(name)), `${name} should open the widget`).toBe(true);
    }

    for (const name of TEXT_ONLY_MUTATIONS) {
      expect(tools.find((t) => t.name === name), `${name} should be registered`).toBeTruthy();
      expect(bindsWidget(metaOf(name)), `${name} should be text-only`).toBe(false);
    }

    await cleanup();
  });
});
