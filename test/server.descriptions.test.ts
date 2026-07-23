/**
 * Guards the card-quality rules embedded in tool descriptions against
 * accidental deletion/truncation during future edits. The rules only reach
 * the calling model through this text, so there's no other way to verify
 * they're actually present.
 */
import { afterEach, describe, expect, it } from "vitest";
import { withTempDecks, connectClient } from "./helpers.js";

async function descriptionOf(toolName: string): Promise<string> {
  const { createServer } = await import("../server.js");
  const client = await connectClient(createServer());
  const { tools } = await client.listTools();
  const tool = tools.find((t) => t.name === toolName);
  if (!tool) throw new Error(`Tool "${toolName}" not registered.`);
  return tool.description ?? "";
}

describe("card-quality rules in tool descriptions", () => {
  afterEach(async () => {
    delete process.env.MEMORA_DECKS;
  });

  it("create_deck describes atomicity, no-leakage, no yes/no, application phrasing, and reverse pairs", async () => {
    const { cleanup } = await withTempDecks({ Seed: [{ front: "x", back: "y" }] });
    const desc = await descriptionOf("create_deck");
    expect(desc).toMatch(/atomic/i);
    expect(desc).toMatch(/leakage/i);
    expect(desc).toMatch(/yes\/no/i);
    expect(desc).toMatch(/application/i);
    expect(desc).toMatch(/reverse=true/);
    await cleanup();
  });

  it("create_quiz describes the same rules adapted for multiple choice", async () => {
    const { cleanup } = await withTempDecks({ Seed: [{ front: "x", back: "y" }] });
    const desc = await descriptionOf("create_quiz");
    expect(desc).toMatch(/atomic/i);
    expect(desc).toMatch(/leakage/i);
    expect(desc).toMatch(/yes\/no/i);
    expect(desc).toMatch(/application/i);
    expect(desc).toMatch(/all\/none of the above/i);
    await cleanup();
  });

  it("edit_card describes the same quality standard", async () => {
    const { cleanup } = await withTempDecks({ Seed: [{ front: "x", back: "y" }] });
    const desc = await descriptionOf("edit_card");
    expect(desc).toMatch(/atomic/i);
    expect(desc).toMatch(/leakage/i);
    expect(desc).toMatch(/yes\/no/i);
    expect(desc).toMatch(/application/i);
    await cleanup();
  });
});
