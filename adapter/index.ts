/**
 * Memsy Provider for MemoryBench
 *
 * This provider connects MemoryBench to the hosted Memsy API at
 * https://api.memsy.io/v1. No local server setup required.
 *
 * Required environment variables:
 *   MEMSY_API_KEY   — your Memsy API key (get one at https://app.memsy.io)
 *   MEMSY_API_URL   — optional override (default: https://api.memsy.io/v1)
 *
 * IMPORTANT – Avoid duplicate events:
 * - Run the benchmark from THIS repo: cd memsy/memorybench && bun run src/index.ts run ...
 * - This provider sends one event PER MESSAGE, matching production usage where each message
 *   turn is its own event. This enables the extraction context window to see real prior turns
 *   and makes include_source_events return individual messages rather than session blobs.
 *
 * Usage:
 *   1. Copy this file to: memorybench/src/providers/memsy/index.ts
 *   2. Copy prompts.ts to: memorybench/src/providers/memsy/prompts.ts
 *   3. Register in src/providers/index.ts
 *   4. Add "memsy" to ProviderName type in src/types/provider.ts
 */

import { createHash } from "crypto";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import type {
  Provider,
  ProviderConfig,
  IngestOptions,
  IngestResult,
  SearchOptions,
  IndexingProgressCallback,
} from "../../types/provider";
import type { UnifiedSession, UnifiedMessage } from "../../types/unified";
import { logger } from "../../utils/logger";
import { MEMSY_PROMPTS } from "./prompts";

// ============================================================
// Memsy API wire types
// ============================================================

interface MemsyEventPayload {
  actor_id: string;
  session_id?: string;
  kind: "user_message" | "assistant_message" | "app_event";
  content: string;
  ts: string; // ISO 8601
  metadata?: string; // opaque JSON string
  event_id?: string; // optional idempotency key; same session → same id → server skips duplicates
}

interface MemsyIngestRequest {
  events: MemsyEventPayload[];
}

interface MemsyIngestResponse {
  event_ids: string[];
}

interface MemsySearchResult {
  id: string;
  content: string;
  score: number;
  metadata?: Record<string, unknown>;
}

interface MemsySearchResponse {
  results: MemsySearchResult[];
}

interface MemsyStatusResponse {
  completed_ids: string[];
  failed_ids: string[];
  pending_ids: string[];
  /** Ids core has no record of. Not repeated in pending_ids. */
  unknown_ids?: string[];
}

// Core caps /status at 500 event_ids per call (memsy/http/schemas.py StatusRequest).
const STATUS_BATCH = 500;

// ============================================================
// Helpers
// ============================================================

/**
 * Org scoped to the conversation so the vector index naturally isolates each
 * conversation's memories without needing actor_id scope filtering (which would
 * require per-conversation overfetch tuning).
 *
 * Format: "org_memorybench_{convId}" e.g. "org_memorybench_conv-26"
 *
 * This ensures that during search, candidates from other conversations are never
 * fetched from the index, eliminating cross-conversation noise while preserving
 * the full candidate pool for reranking and diversity selection.
 */
function getRunScopedOrgId(containerTag: string): string {
  const convId = conversationIdFromContainerTag(containerTag);
  return `org_memorybench_${convId}`;
}

/**
 * Deterministic event_id for idempotency (like Mem0: provider does not send event_id from API;
 * we send a content-derived id so the server can skip duplicates without in-memory state).
 */
function deterministicEventId(
  orgId: string,
  sessionId: string,
  ts: string,
  content: string,
): string {
  const h = createHash("sha256")
    .update(orgId + "\0" + sessionId + "\0" + ts + "\0" + content, "utf8")
    .digest();
  return "ev_" + h.slice(0, 20).toString("hex");
}

/**
 * The conversation a containerTag ("<questionId>-<runId>") belongs to. Ingest and
 * search both take actor_id from here, so they always agree.
 *
 * LoCoMo asks many questions about one conversation ("conv-26-q5-<runId>"), so
 * "-q<N>..." is stripped and they share "conv-26". In the other benchmarks each
 * question has its own sessions, so the whole tag is the scope.
 */
function conversationIdFromContainerTag(containerTag: string): string {
  return containerTag.replace(/-q\d+.*$/, "") || containerTag;
}

type ImageEntry = { blip_caption: string; speaker: string } | null;

// Same path the LoCoMo loader reads (benchmarks/locomo/index.ts DEFAULT_DATA_PATH).
const LOCOMO_DATA_PATH =
  process.env.LOCOMO_DATA_PATH || "./data/benchmarks/locomo/locomo10.json";

let locomoImagesCache: Map<string, ImageEntry[]> | null = null;

/**
 * Image captions per LoCoMo session, keyed by sessionId ("<sample_id>-session_<N>")
 * and aligned by index with the session's messages.
 *
 * The LoCoMo loader maps each turn to {role, content, speaker} and drops
 * `blip_caption`, so sessions arrive without `metadata.message_images` and
 * every image detail ("a painting of a sunset with a palm tree") is lost before
 * ingest. Read the captions from the dataset file the loader already downloaded.
 * The loader keeps message order 1:1, so turn N here is message N there.
 *
 * Empty map when the file is absent (non-LoCoMo runs) — lookups then miss and
 * ingest is unchanged.
 */
function locomoImagesBySession(): Map<string, ImageEntry[]> {
  if (locomoImagesCache) return locomoImagesCache;
  const fullPath = join(process.cwd(), LOCOMO_DATA_PATH);
  // Not cached: in a long-lived process (the UI) the file may be downloaded later.
  if (!existsSync(fullPath)) return new Map();

  const items = JSON.parse(readFileSync(fullPath, "utf8")) as Array<{
    sample_id: string;
    conversation: Record<string, unknown>;
  }>;
  const bySession = new Map<string, ImageEntry[]>();
  for (const item of items) {
    for (const [key, turns] of Object.entries(item.conversation)) {
      if (!/^session_\d+$/.test(key) || !Array.isArray(turns)) continue;
      const images = (
        turns as Array<{ speaker: string; blip_caption?: string }>
      ).map((t) =>
        t.blip_caption
          ? { blip_caption: t.blip_caption, speaker: t.speaker }
          : null,
      );
      if (images.some((i) => i !== null)) {
        bySession.set(`${item.sample_id}-${key}`, images);
      }
    }
  }
  logger.info(`Loaded LoCoMo image captions for ${bySession.size} sessions`);
  locomoImagesCache = bySession;
  return bySession;
}

/**
 * Translate a UnifiedSession into one MemsyEventPayload PER MESSAGE.
 *
 * Each message turn becomes its own event, matching production usage where
 * the client sends one event per turn. This allows the extraction context
 * window to see real prior turns (same session_id) and makes
 * include_source_events return individual messages rather than blobs.
 *
 * actor_id is the conversation-level ID so all sessions from the same
 * conversation share one actor scope, eliminating cross-conversation noise.
 *
 * Timestamps are synthetic: session date + 1 second per message index.
 */
function sessionToMessages(
  session: UnifiedSession,
  orgId: string,
  convId: string,
): MemsyEventPayload[] {
  const sessionId = session.sessionId ?? "";
  // Events carry the session's own date. A missing or unparseable one stops the
  // run: falling back to now would date the memories to the run day, and every
  // time question about them would then be wrong for a reason the score hides.
  const rawDate = session.metadata?.date as string | undefined;
  const baseTs = rawDate ? new Date(rawDate).getTime() : NaN;
  if (Number.isNaN(baseTs)) {
    throw new Error(`Session ${sessionId} has no usable date (got ${JSON.stringify(rawDate)})`);
  }

  const messageImages =
    (session.metadata?.message_images as ImageEntry[] | undefined) ??
    locomoImagesBySession().get(sessionId) ??
    [];

  const meta: Record<string, string> = {};
  if (session.metadata?.speakerA)
    meta.speaker_a = session.metadata.speakerA as string;
  if (session.metadata?.speakerB)
    meta.speaker_b = session.metadata.speakerB as string;
  const metadata =
    Object.keys(meta).length > 0 ? JSON.stringify(meta) : undefined;

  return session.messages.map((msg: UnifiedMessage, idx: number) => {
    const imgData = messageImages[idx];
    const imgPrefix = imgData?.blip_caption
      ? `[${msg.speaker ?? imgData.speaker} shared an image: ${imgData.blip_caption}] `
      : "";
    const speakerName =
      msg.speaker ??
      (msg.role === "user"
        ? "User"
        : msg.role === "assistant"
          ? "Assistant"
          : "System");
    const content = `${speakerName}: ${imgPrefix}${msg.content}`;
    const ts = new Date(baseTs + idx * 1000).toISOString();
    const kind: "user_message" | "assistant_message" | "app_event" =
      msg.role === "user"
        ? "user_message"
        : msg.role === "assistant"
          ? "assistant_message"
          : "app_event";
    return {
      actor_id: convId,
      session_id: sessionId,
      kind,
      content,
      ts,
      event_id: deterministicEventId(orgId, sessionId, ts, content),
      ...(metadata !== undefined ? { metadata } : {}),
    };
  });
}

// ============================================================
// Provider
// ============================================================

export class MemsyProvider implements Provider {
  name = "memsy";
  prompts = MEMSY_PROMPTS;
  concurrency = {
    default: 50,
    search: 10,
  };
  /**
   * Wait before retrying an unreranked search. Core turns reranking off for 30 s
   * after 3 timeouts in a row (MEMSY_RERANK_TIMEOUT_BREAKER_COOLDOWN_SECS), so a
   * sooner retry would meet the same state.
   */
  rerankRetryMs = 35_000;
  /** How long an event may stay unknown to core before the run stops. */
  unknownEventsTimeoutMs = 60_000;
  private baseUrl: string = "";
  private apiKey: string = "";
  /** Event IDs we've already sent this run; skip them on subsequent ingest calls. */
  private sentEventIds = new Set<string>();

  async initialize(config: ProviderConfig): Promise<void> {
    this.baseUrl =
      config.baseUrl || process.env.MEMSY_API_URL || "https://api.memsy.io/v1";
    this.apiKey = config.apiKey || process.env.MEMSY_API_KEY || "";

    if (!this.apiKey) {
      throw new Error(
        "Memsy provider requires an API key. Set MEMSY_API_KEY in your environment or .env file.",
      );
    }

    try {
      const response = await fetch(`${this.baseUrl}/health`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
      });
      if (!response.ok) {
        throw new Error(`Health check failed: ${response.status}`);
      }
      logger.info(`Initialized Memsy provider at ${this.baseUrl}`);
    } catch (e) {
      throw new Error(
        `Failed to connect to Memsy API at ${this.baseUrl}: ${e}`,
      );
    }
  }

  async ingest(
    sessions: UnifiedSession[],
    options: IngestOptions,
  ): Promise<IngestResult> {
    const orgId = getRunScopedOrgId(options.containerTag);
    const convId = conversationIdFromContainerTag(options.containerTag);

    // One event per message (production model)
    const allEvents: MemsyEventPayload[] = sessions.flatMap((session) =>
      sessionToMessages(session, orgId, convId),
    );

    // Deduplicate: skip message events already sent this run
    const events = allEvents.filter((e) => {
      const id =
        e.event_id ??
        deterministicEventId(orgId, e.session_id ?? "", e.ts, e.content);
      if (this.sentEventIds.has(id)) return false;
      this.sentEventIds.add(id);
      return true;
    });

    if (events.length === 0) {
      logger.debug(
        `Ingest skipped ${allEvents.length} already-sent message events`,
      );
      return { documentIds: [] };
    }

    const requestBody: MemsyIngestRequest = { events };

    const response = await fetch(`${this.baseUrl}/ingest`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      throw new Error(
        `Ingest failed: ${response.status} ${await response.text()}`,
      );
    }

    const data = (await response.json()) as MemsyIngestResponse;
    logger.debug(
      `Ingested ${data.event_ids.length} message events from ${sessions.length} sessions`,
    );

    return { documentIds: data.event_ids };
  }

  async awaitIndexing(
    result: IngestResult,
    containerTag: string,
    onProgress?: IndexingProgressCallback,
  ): Promise<void> {
    if (result.documentIds.length === 0) {
      onProgress?.({ completedIds: [], failedIds: [], total: 0 });
      return;
    }

    const total = result.documentIds.length;
    let backoffMs = 1000;
    let unknownSince: number | null = null;

    onProgress?.({ completedIds: [], failedIds: [], total });

    while (true) {
      const status: MemsyStatusResponse = {
        completed_ids: [],
        failed_ids: [],
        pending_ids: [],
      };
      const unknownIds: string[] = [];
      let retry = false;
      for (let i = 0; i < total && !retry; i += STATUS_BATCH) {
        let response: Response;
        let part: MemsyStatusResponse | null = null;
        try {
          response = await fetch(`${this.baseUrl}/status`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${this.apiKey}`,
            },
            body: JSON.stringify({
              event_ids: result.documentIds.slice(i, i + STATUS_BATCH),
            }),
          });
          if (response.ok) part = (await response.json()) as MemsyStatusResponse;
        } catch (e) {
          // Dropped socket (e.g. keep-alive race with uvicorn): poll again.
          logger.warn(`Status check network error: ${e}`);
          retry = true;
          break;
        }
        if (response.status >= 400 && response.status < 500) {
          // A 4xx won't fix itself; fail instead of polling forever.
          throw new Error(
            `Status check failed: ${response.status} ${await response.text()}`,
          );
        }
        if (!part) {
          logger.warn(`Status check failed: ${response.status}`);
          retry = true;
          break;
        }
        status.completed_ids.push(...part.completed_ids);
        status.failed_ids.push(...part.failed_ids);
        status.pending_ids.push(...part.pending_ids);
        unknownIds.push(...(part.unknown_ids ?? []));
      }

      if (retry) {
        await new Promise((r) => setTimeout(r, backoffMs));
        backoffMs = Math.min(backoffMs * 1.5, 10000);
        continue;
      }

      onProgress?.({
        completedIds: status.completed_ids,
        failedIds: status.failed_ids,
        total,
      });

      // Scoring without these memories would blame search for an ingest problem.
      if (status.failed_ids.length > 0) {
        throw new Error(
          `${status.failed_ids.length} of ${total} events failed to index (e.g. ${status.failed_ids[0]}). ` +
            "Check memsy-core's logs, clear its data and start a new run.",
        );
      }

      if (unknownIds.length === 0) {
        unknownSince = null;
        if (status.pending_ids.length === 0) return;
      } else {
        unknownSince ??= Date.now();
        if (Date.now() - unknownSince >= this.unknownEventsTimeoutMs) {
          throw new Error(
            `Memsy has no record of ${unknownIds.length} of ${total} ingested events (e.g. ${unknownIds[0]}).`,
          );
        }
      }

      await new Promise((r) => setTimeout(r, backoffMs));
      backoffMs = Math.min(backoffMs * 1.2, 5000);
    }
  }

  /**
   * Benchmark scores need reranked results. A rerank that times out (or a
   * tripped breaker, or no reranker configured) silently falls back to fused
   * scores, so an unreranked search is tried once more after rerankRetryMs and
   * then throws, which stops the run. Resume it with the same run ID.
   */
  async search(query: string, options: SearchOptions): Promise<unknown[]> {
    for (let attempt = 1; ; attempt++) {
      const results = await this.searchOnce(query, options);
      if (results.length === 0 || results.some((r) => r.metadata?.reranker_used === true)) {
        return results;
      }
      if (attempt === 2) {
        throw new Error(
          "Search returned without reranking twice. Start memsy-core with COHERE_API_KEY " +
            "and MEMSY_RERANK_TIMEOUT_SECS=5 (see README).",
        );
      }
      logger.warn(
        `Search returned without reranking; retrying once in ${this.rerankRetryMs / 1000}s.`,
      );
      await new Promise((r) => setTimeout(r, this.rerankRetryMs));
    }
  }

  private async searchOnce(
    query: string,
    options: SearchOptions,
  ): Promise<MemsySearchResponse["results"]> {
    const convId = conversationIdFromContainerTag(options.containerTag);

    const response = await fetch(`${this.baseUrl}/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        query,
        actor_id: convId,
        limit: options.limit ?? 10,
        threshold: options.threshold || 0.3,
        include_source_events: true,
      }),
    });

    if (!response.ok) {
      throw new Error(`Search failed: ${response.status}`);
    }

    const data = (await response.json()) as MemsySearchResponse;
    return data.results;
  }

  async clear(containerTag: string): Promise<void> {
    const response = await fetch(
      `${this.baseUrl}/clear/${encodeURIComponent(containerTag)}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${this.apiKey}` },
      },
    );

    if (!response.ok) {
      logger.warn(`Clear failed: ${response.status}`);
      return;
    }

    logger.info(`Cleared memories for container: ${containerTag}`);
  }
}

export default MemsyProvider;
