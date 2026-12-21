/**
 * Custom prompts for Memsy provider in MemoryBench.
 *
 * Memsy extracts multiple memory types (episodic, semantic, procedural, etc.)
 * which requires slightly different prompts for answer generation.
 *
 * Examples in these prompts must not come from a benchmark's own data: rules
 * written around the questions they are scored on overstate the score.
 */

import type { ProviderPrompts } from "../../types/prompts";

function humanDate(iso?: string): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  // UTC keeps the stored calendar day; matches the "7 May 2023" answer format.
  return d.toLocaleDateString("en-GB", {
    timeZone: "UTC",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

export const MEMSY_PROMPTS: ProviderPrompts = {
  /**
   * Answer prompt for generating responses from retrieved memories.
   * Memsy returns rich memory objects with type, weight, and metadata.
   */
  answerPrompt: (
    question: string,
    context: unknown[],
    questionDate?: string,
  ): string => {
    const memories = context as Array<{
      content: string;
      score: number;
      metadata?: {
        type?: string;
        kind?: string;
        weight?: number;
        observed_at?: string;
        effective_from?: string;
        time?: string;
        evidence_facts?: string[];
        summary?: string;
        entities?: string[];
        composite?: boolean;
        source_events?: Array<{
          event_id: string;
          kind: string;
          content: string;
          ts: string;
        }>;
      };
    }>;

    // Separate composite (session overview) memories from atomic evidence memories
    const atomicMemories = memories.filter((m) => !m.metadata?.composite);
    const compositeMemories = memories.filter((m) => m.metadata?.composite);

    // Preserve retrieval/reranker order — the most relevant memories appear first.
    // Each memory still carries a human-readable date label so the LLM can reason
    // about timelines without losing the relevance signal from the reranker.
    const formattedMemories = atomicMemories
      .map((m, i) => {
        const eventIso = m.metadata?.effective_from;
        const saidIso = m.metadata?.observed_at;
        const event = humanDate(eventIso) || eventIso;
        const said = humanDate(saidIso) || saidIso;
        // Both dates when they differ: relative phrases are relative to "said".
        const display =
          event && said && event !== said
            ? `event: ${event}; said: ${said}`
            : event || said || "unknown date";
        return `[${i + 1}] (${display})\n${m.content}`;
      })
      .join("\n\n");

    const backgroundSection =
      compositeMemories.length > 0
        ? `\n\n## Background Context (session overview — use for orientation only, prefer specific memories above for your answer)\n${compositeMemories.map((m) => (m.metadata?.summary ? `- ${m.metadata.summary}` : `- ${m.content.slice(0, 300)}`)).join("\n")}`
        : "";

    // Collect unique source events across all atomic memories (deduplicated by event_id).
    // These are the original raw conversation blobs from which memories were extracted.
    const MAX_EVENT_CHARS = 3000;
    const sourceEventMap = new Map<
      string,
      { event_id: string; kind: string; content: string; ts: string }
    >();
    for (const m of atomicMemories) {
      for (const ev of m.metadata?.source_events ?? []) {
        if (!sourceEventMap.has(ev.event_id)) {
          sourceEventMap.set(ev.event_id, ev);
        }
      }
    }
    const conversationSection =
      sourceEventMap.size > 0
        ? `\n\n## Conversation Context (original source text — use for verbatim phrasing and detail not captured in memories above)\n${[
            ...sourceEventMap.values(),
          ]
            .map(
              (ev) =>
                `(said: ${humanDate(ev.ts) || "unknown date"})\n` +
                ev.content.slice(0, MAX_EVENT_CHARS) +
                (ev.content.length > MAX_EVENT_CHARS ? "…" : ""),
            )
            .join("\n\n---\n\n")}`
        : "";

    // Only emit a date anchor when the harness supplies an explicit question date.
    // Falling back to the latest memory date produces wrong anchors for temporal questions.
    const dateContext = questionDate
      ? `Today's date is ${questionDate}. Consider this when interpreting temporal references.\n\n`
      : "";

    return `${dateContext}Answer the question using only the memories below.

## Question
${question}

## Memories
Each memory and conversation turn shows its date in parentheses. When two dates are shown, "event" is when it happened and "said" is when it was mentioned; a relative phrase ("last week") is relative to the date it was said.

${formattedMemories}${backgroundSection}${conversationSection}

## Instructions
- Answer only from the memories and conversation text above.
- Take every date from the memories (or from "Today's date" if it is given). Never use your own knowledge of today's date or the current year.
- If the memories do not contain the answer, reply "I don't know".
- Reply with the answer only, concisely, without your reasoning.

Answer:`;
  },
};
