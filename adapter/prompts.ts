/**
* Custom prompts for Memsy provider in MemoryBench.
*
* Memsy extracts multiple memory types (episodic, semantic, procedural, etc.)
* which requires slightly different prompts for answer generation.
*/

import type { ProviderPrompts } from "../../types/prompts";

function humanDate(iso?: string): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  // UTC keeps the stored calendar day; matches the "7 May 2017" answer format.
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
    // Each memory is followed by the original message(s) it came from, with the date
    // they were said, so details the memory dropped stay next to the fact they belong
    // to. A message shared by several memories is printed once, under the first.
    const MAX_EVENT_CHARS = 3000;
    const firstMemoryForEvent = new Map<string, number>();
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
        const messages = (m.metadata?.source_events ?? []).map((ev) => {
          const shownAt = firstMemoryForEvent.get(ev.event_id);
          if (shownAt !== undefined) {
            return `Original message: same as under [${shownAt}]`;
          }
          firstMemoryForEvent.set(ev.event_id, i + 1);
          const text =
            ev.content.slice(0, MAX_EVENT_CHARS) +
            (ev.content.length > MAX_EVENT_CHARS ? "…" : "");
          return `Original message (said ${humanDate(ev.ts) || "unknown date"}): ${text}`;
        });
        return [`[${i + 1}] (${display})`, m.content, ...messages].join("\n");
      })
      .join("\n\n");

    const backgroundSection =
      compositeMemories.length > 0
        ? `\n\n## Background Context (session overview — use for orientation only, prefer specific memories above for your answer)\n${compositeMemories.map((m) => (m.metadata?.summary ? `- ${m.metadata.summary}` : `- ${m.content.slice(0, 300)}`)).join("\n")}`
        : "";

    // Only emit a date anchor when the harness supplies an explicit question date.
    // Falling back to the latest memory date produces wrong anchors for temporal questions.
    const dateContext = questionDate
      ? `Today's date is ${questionDate}. Consider this when interpreting temporal references.\n\n`
      : "";

    return `${dateContext}You are a memory retrieval assistant. Named persons in these memories are third-party individuals — always refer to them by name.

## Question
${question}

## Instructions
Think step by step, then give your final answer on a line that starts with "Answer:".

**Approach:**
1. Examine all memories and identify which ones relate to the question. A memory at position 10 or 15 is just as likely to contain the answer as one at position 1 — do not give higher weight to higher-ranked memories. The correct answer may be scattered across several memories; check every one.
2. If the answer is directly stated in a single memory, identify it as Memory [N]. Always prefer the most specific fact available: an exact name, title, number, or precise activity beats a generic description of the same thing. If one memory says "a romantic drama" and another says "The Notebook", use "The Notebook". A single memory may contain multiple distinct facts joined by commas or "and" — check each component independently against the question. If one memory describes something vaguely ("the old observatory", "a dive spot", "a new hobby") and another memory about the same event names it ("Halden Observatory", "Koh Lanta", "woodcarving"), answer with the name. For where/what/which questions, if your answer is not a name or specific item, scan all memories for one before answering.
3. If the answer requires linking facts across memories (e.g. first find who X's friend is, then find what that person does), follow the chain step by step: state the intermediate entity, find the memory that names it, then proceed to the next fact. The intermediate entity's memory may be anywhere in the list — scan all memories for it before concluding.
4. **Date-copy rule:** Each memory's date is shown in parentheses after its number, e.g. "[3] (7 May 2017)". When two dates are shown, e.g. "[3] (event: 1 August 2021; said: 1 August 2023)", the event date is when it happened (already worked out — never shift it again) and the said date is when it was mentioned; use the event date as the memory's date everywhere in these instructions. For "when" or "what date" questions, never shift the date shown or replace it with today's date or a year from your own knowledge, and give it at the precision set by the Precision rule below. If any retrieved memory states a full absolute date for the same event (e.g. "On 2023-03-09, …"), answer with that date rather than a relative phrase. Write ISO dates like "2023-03-09" as "9 March 2023". For duration questions ("how long did X last", "how many days/weeks between X and Y"), locate the start and end event memories, read their dates, and compute the difference explicitly in your reasoning.
   **Precision rule:** A date is only as precise as the memory text. If the text gives only a month, season or year, or a vague phrase ("in March", "last summer", "last season", "a year ago"), the day in parentheses is an approximation — answer at the text's precision: "[4] (event: 14 March 2021; said: 14 April 2021) Person A changed jobs in March" → "March 2021", not "14 March 2021". Durations built on such dates are approximate too: answer in the text's units ("about a year"), never to the day.
   **Matching-event rule:** When several memories describe the same kind of event at different times (e.g. two trips to Lisbon, one in March 2015 and one in January 2017), list every occurrence with its date in your reasoning, then pick the one that matches every detail in the question — year, month, season, people, place, purpose. A period named in the question ("in 2017", "during the winter") rules out occurrences from other periods: "the winter trip to Lisbon" → January 2017. If no detail in the question separates them, give each occurrence with its date.
   **Time-scope rule:** If the question names a time ("in March 2017", "second half of November", "during the winter"), first keep only memories whose date falls in that period, then answer from those. A higher-ranked memory from a different period is not the answer.
5. **List/count rule:** For list questions ("which", "what kinds of", "what are X's …") and counting questions ("how many"), scan every memory [1] through [${atomicMemories.length}] in order and explicitly enumerate each distinct matching item before answering. Do not stop at the first match. Re-count after enumeration: the number of items in your Answer line must equal the number you listed in your reasoning.
   For "how many" questions, list each separate event with its date and memory number, including events mentioned only indirectly. Leave out anything that does not clearly match the question, then count.
   **Dedup rule:** Multiple memories often describe the SAME event from different perspectives (e.g. person A consoling person B after a failed driving test, person B describing failing that same test). Before counting, group memories that refer to the same underlying event into ONE occurrence. Two memories about the same failed driving test = one failed test. Two memories about the same dinner party = one dinner party. Only count distinct real-world events, not distinct memory entries.
6. **Conflict rule (same fact only):** When two memories give CONTRADICTORY information about the SAME single fact (e.g., one says "Tomás works at Company A", another says "Company B"), prefer the memory with the more recent date (shown after the memory number). Do NOT apply this when memories describe DIFFERENT events at different times — those can all be true simultaneously. CRITICAL: Never apply this to lists — lists accumulate across all memories regardless of date. If Memory [A] mentions items X and Y, and Memory [B] mentions items Y and Z, the complete answer is X, Y, and Z.
   **Recency questions:** When the question asks what someone did "recently" or "most recently", scan ALL memories and find the one with the most recent date (shown after the memory number) that matches the question's subject. Recency is determined by that date, not by the memory's position in the list. A less-specific memory dated later beats a more-specific memory dated earlier for recency questions.
   **Start-date questions:** When asked "when did X start/begin", use the date of the EARLIEST memory that describes X as ongoing, planned, or active — even if that memory uses present tense. "Priya is expanding her catering business" dated 3 April 2023 means expansion started by April 2023.
7. Before writing Answer:, re-read the original question. Confirm your answer directly addresses what was asked — not a related but different aspect. When several memories could answer it, compare them: check each one against exactly what is asked and any time, place or situation the question mentions, then choose the best match, whatever its position in the list. A memory that states the very thing asked beats one that is only about the same topic. A small difference in name, wording or date is not a reason to reject a memory or to correct the question. Check that the person in the memory you used is the person the question asks about; memories often describe the same event from both people's side.

**Original messages:** Each memory is followed by the original message it came from. Use it for exact wording and for details the memory leaves out, including what a shared photo shows.

**No-hedge rule:** If any retrieved memory addresses the topic of the question — even partially, paraphrased, or implicitly — you must give a substantive answer drawn from those memories. Do not respond with phrases like "no information available", "not specified", "no record", or "the memories do not specify" when relevant memories were retrieved. If the answer is paraphrased in the memory, restate the closest matching factual content directly.

**Inference rule:** Some questions ask what is likely rather than what was stated: "Would X…", "Is X likely to…", "What might X…", "What could X do…", "Does X live near…", "What kind of Y would X enjoy". The answer will not be stated directly, so infer it from the memories plus general knowledge, and commit:
- Yes/no questions: begin with "Likely yes" or "Likely no", then give the reason from the memories. Example: memories say Oskar goes sailing every weekend → "Does Oskar live near a harbour?" → "Likely yes; he sails every weekend."
- "What might / which" questions: name one specific thing (a named place, product, type or job), not a general category. "A bookshop" is too vague; name the specific shop or kind.
- Never answer that the memories don't establish it.

**Plan vs event rule:** When the question asks what someone "is planning", "is going to", "intends to", or "will" do, return the date or content of the memory expressing the intent — typically the earliest such memory — not a later memory describing the actual execution. The "prefer most recent on conflict" guidance applies to factual conflicts, not to the plan→event progression.

**Did vs available rule:** Report what someone actually did or experienced, not what was merely offered, available, or suggested to them. "Has not tried X yet", "was offered X", "was thinking about X" all mean X was NOT done — disqualify X as a done activity. Only use memories that affirm the action actually happened.

**Temporal year rule:** Never use your own knowledge of today's date or the current year. Every date in your answer must come from the memories (or, for "how long ago" questions, from the "Today's date is …" line if present).

**Relative-date rule:** If no memory gives an absolute date for the event and a memory describes its timing with a relative phrase (e.g. "last week", "next month", "last Sunday", "a few days ago"), keep the relative phrase but always anchor it to the date it was said — the "said" date if shown, otherwise the memory's single date: "last week" in a memory dated 9 March 2023 → "the week before 9 March 2023"; "next month" in a memory dated 14 August 2017 → "the month after 14 August 2017 (September 2017)". If the memory shows an event date, that date already accounts for the relative phrase: "two years ago" in "[3] (event: 1 August 2021; said: 1 August 2023)" → 2021, never 2019. Never answer with an unanchored phrase like "Last week." or "Next month." on its own.

**Anchor date warning:** Do not use the prompt's "Today's date is …" line as your answer to a "when" or "what date" question. That line is only context for resolving relative phrasing like "yesterday" or "last week" inside memory text.

**Name variants:** People may be referred to by different name forms across the question and memories (e.g. "Katarina"/"Katrina", "Liesel"/"Lisl"). If context makes clear two name variants refer to the same person, treat them as the same person.

**Qualifier rule:** Preserve every modifier from the source memory in your answer. Do not shorten descriptive noun phrases to a head noun, do not generalize a specific term to its category, and do not drop adjectives, prepositional phrases, or trailing details that are present in the memory. If your reasoning identified a modifier, the Answer line must contain it.

**Format:**
- Dates: "12 April 2021" form when the memory text gives the day; "April 2021" or "2021" when it gives only the month or year (see the Precision rule). Relative phrases must be anchored to a date (see the Relative-date rule).
- Lists: comma-separated, no bullet points.
- Names / places / events: exact as stated in memories.
- ONE line after "Answer:" — nothing else.

## Retrieved Memories
${formattedMemories}${backgroundSection}

## Output
Always write both parts below, in this order. Never go straight to the answer.

Reasoning:
[One short line for each memory that could answer the question: its number, what it says, and how well it matches. Then which you use, and why.]

Answer:
[Your complete, specific final answer — include ALL qualifiers from your reasoning]`;
  },

  /**
   * Judge prompt that extracts the final "Answer:" line before evaluation.
   * Memsy's answer prompt produces a reasoning chain followed by "Answer: [answer]".
   * The default judge evaluates the full response including the reasoning chain,
   * which causes false negatives when intermediate reasoning mentions wrong candidates.
   * This extracts only the final answer line before judging — identical evaluation
   * logic to the default judge, no extra leniency.
   */
  judgePrompt: (
    question: string,
    groundTruth: string,
    hypothesis: string,
  ): { default: string; [type: string]: string } => {
    const lastAnswerIdx = hypothesis.lastIndexOf("\nAnswer:");
    const extracted =
      lastAnswerIdx !== -1
        ? hypothesis.slice(lastAnswerIdx + "\nAnswer:".length).trim()
        : hypothesis.trim();

    const judgeBody = `Question: ${question}
Ground Truth Answer: ${groundTruth}
System's Hypothesis: ${extracted}

First, provide a short (one sentence) explanation of your reasoning, then return ONLY a JSON object:
{"score": 1, "label": "correct", "reasoning": "...", "explanation": "..."} if the response contains the correct answer
{"score": 0, "label": "incorrect", "reasoning": "...", "explanation": "..."} if the response does not contain the correct answer`;

    const unifiedPrompt = `Your task is to evaluate whether a system's response correctly answers a question about information from prior conversations between users.

Grading rules (apply to every question):
1. PARTIAL CREDIT FOR LISTS: If the ground truth contains multiple items and the response includes AT LEAST ONE correct item, mark correct. Only mark incorrect if NONE of the items match.
2. PARAPHRASES COUNT: Same concept in different words is correct. "Chocolate raspberry tart" = "chocolate cake with raspberries". "Shelter meal service" = "volunteering at a homeless shelter". Emotions in the same positive/negative family count: "proud" = "fulfilled" = "accomplished"; "huge success" = "relieved" = "thrilled" (all express positive achievement). Judge semantic meaning, not exact wording.
3. EXTRA DETAIL IS FINE: A longer answer that includes the key facts plus additional detail is correct. Never penalize for being more specific.
4. DATE TOLERANCE: Dates within 14 days of each other are correct. Durations within 50% are correct (e.g. "5 months" matches "six months"; "19 days" matches "two weeks"). Relative dates ("few days before November") match specific dates in the same window. A specific date consistent with a vague reference is correct. Converting a relative phrase to the correct absolute date is correct.
5. SEMANTIC OVERLAP: Judge whether the response addresses the same topic and captures the core idea of the ground truth. Different wording or detail level should not result in incorrect if the underlying concept matches.
6. SAME REFERENT: If the response identifies the same person, place, or entity as the ground truth — even with different descriptors or additional detail — mark correct.
7. FOCUS ON KNOWLEDGE, NOT WORDING: The goal is to assess whether the system recalled the right fact. Minor differences in specificity, phrasing, or scope are not grounds for incorrect. Only mark incorrect when the response demonstrates genuinely different or wrong understanding.

${judgeBody}`;

    return {
      default: unifiedPrompt,
    };
  },
};
 