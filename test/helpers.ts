/**
 * Shared test setup: points MEMORA_DECKS at a throwaway temp file so tests never
 * touch the real data/decks.json, and wires an MCP Client to a server instance
 * over an in-memory transport so tool handlers can be exercised end-to-end.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { DeckMap } from "../decks.js";

/**
 * decks.ts resolves its storage path from MEMORA_DECKS once, at module load
 * time, so callers must vi.resetModules() (done here) and then dynamically
 * `await import("../decks.js")` / `await import("../server.js")` to pick up
 * the new path — a static top-level import would keep the previous module
 * instance (and its previous DECKS_PATH) across tests.
 */
export async function withTempDecks(
  decks: DeckMap,
): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "memora-test-"));
  const file = path.join(dir, "decks.json");
  await writeFile(file, JSON.stringify(decks, null, 2), "utf-8");
  process.env.MEMORA_DECKS = file;
  vi.resetModules();
  return {
    path: file,
    cleanup: async () => {
      delete process.env.MEMORA_DECKS;
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Connects a fresh SDK Client to `server` over a linked in-memory transport pair. */
export async function connectClient(server: McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "memora-test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}
