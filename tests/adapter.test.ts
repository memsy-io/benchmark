/**
 * Tests for the Memsy adapter and the patches setup.sh applies.
 * They run against the installed copy, so run ./setup.sh first, then:
 *   bun test ./tests/
 * No network or API keys: Memsy is a local mock server.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { LoCoMoBenchmark } from "../memorybench/src/benchmarks/locomo";
import { buildJudgePrompt } from "../memorybench/src/judges/base";
import { getJudgePromptForType } from "../memorybench/src/prompts/defaults";
import { MemsyProvider } from "../memorybench/src/providers/memsy";
import { MEMSY_PROMPTS } from "../memorybench/src/providers/memsy/prompts";
import { getModelConfig } from "../memorybench/src/utils/models";

const ROOT = join(import.meta.dir, "..");
const DATA = join(ROOT, "memorybench/data/benchmarks/locomo/locomo10.json");

// run.sh starts the benchmark here, and the adapter finds the LoCoMo file from it.
process.chdir(join(ROOT, "memorybench"));

type Reply = { status?: number; body?: unknown };
type Call = { path: string; body: any; at: number };
let calls: Call[] = [];
let handler: (path: string, body: any, nth: number) => Reply;
let server: ReturnType<typeof Bun.serve>;
let memsy: MemsyProvider;

const to = (path: string) => calls.filter((c) => c.path === path);

beforeEach(async () => {
  calls = [];
  handler = (path, body) =>
    path === "/ingest" ? { body: { event_ids: body.events.map((e: any) => e.event_id) } } : { body: {} };
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/health") return Response.json({ status: "ok" });
      const body = await req.json();
      calls.push({ path, body, at: Date.now() });
      const r = handler(path, body, to(path).length);
      return Response.json(r.body ?? {}, { status: r.status ?? 200 });
    },
  });
  memsy = new MemsyProvider();
  await memsy.initialize({ apiKey: "k", baseUrl: `http://localhost:${server.port}` } as any);
  memsy.rerankRetryMs = 50;
});
afterEach(() => server.stop(true));

const session = (over: any = {}) => ({
  sessionId: "conv-1-session_1",
  messages: [
    { role: "user", content: "hello", speaker: "Ann" },
    { role: "assistant", content: "hi", speaker: "Bob" },
  ],
  metadata: { date: "2023-05-07T10:00:00.000Z" },
  ...over,
});
const ingest = (s: any, tag = "conv-1-q0-run1") => memsy.ingest([s], { containerTag: tag } as any);
const sent = () => to("/ingest").flatMap((c) => c.body.events);
const ids = (n: number) => Array.from({ length: n }, (_, i) => `ev_${i}`);
const done = (body: any): Reply => ({
  body: { completed_ids: body.event_ids, failed_ids: [], pending_ids: [], unknown_ids: [] },
});

describe("ingest", () => {
  test("sends one event per message, dated from the session, one second apart", async () => {
    await ingest(session());
    expect(sent().map((e) => [e.ts, e.kind, e.content])).toEqual([
      ["2023-05-07T10:00:00.000Z", "user_message", "Ann: hello"],
      ["2023-05-07T10:00:01.000Z", "assistant_message", "Bob: hi"],
    ]);
  });

  test.each([[undefined], [""], ["not a date"]])("stops on an unusable session date: %p", async (date) => {
    await expect(ingest(session({ metadata: { date } }))).rejects.toThrow("has no usable date");
    expect(to("/ingest")).toHaveLength(0);
  });

  test("puts a caption on the turn that shared the image, and only there", async () => {
    await ingest(
      session({
        metadata: {
          date: "2023-05-07T10:00:00Z",
          message_images: [null, { blip_caption: "a red kite", speaker: "Bob" }],
        },
      }),
    );
    expect(sent().map((e) => e.content)).toEqual([
      "Ann: hello",
      "Bob: [Bob shared an image: a red kite] hi",
    ]);
  });

  test("does not send the same session twice, and gives stable event ids", async () => {
    const first = await ingest(session());
    const again = await ingest(session(), "conv-1-q1-run1");
    expect(again.documentIds).toEqual([]);
    expect(to("/ingest")).toHaveLength(1);
    const other = new MemsyProvider();
    await other.initialize({ apiKey: "k", baseUrl: `http://localhost:${server.port}` } as any);
    expect((await other.ingest([session()] as any, { containerTag: "conv-1-q0-run2" } as any)).documentIds)
      .toEqual(first.documentIds);
  });

  test("reports a failed ingest", async () => {
    handler = () => ({ status: 500 });
    await expect(ingest(session())).rejects.toThrow("Ingest failed: 500");
  });
});

describe("ingest and search use the same actor", () => {
  const actors = async (sessionId: string, tag: string) => {
    handler = (path, body) =>
      path === "/search"
        ? { body: { results: [] } }
        : { body: { event_ids: body.events.map((e: any) => e.event_id) } };
    await ingest(session({ sessionId }), tag);
    await memsy.search("q", { containerTag: tag } as any);
    return [sent()[0].actor_id, to("/search")[0].body.actor_id];
  };

  test("LoCoMo", async () => {
    expect(await actors("conv-26-session_4", "conv-26-q5-run1")).toEqual(["conv-26", "conv-26"]);
  });
  test("LongMemEval, with each question kept apart", async () => {
    const [stored, searched] = await actors("e47becba-session-0", "e47becba-run1");
    expect(searched).toBe(stored);
    expect(stored).toContain("e47becba");
  });
});

describe("awaitIndexing", () => {
  const wait = (n: number, onProgress?: any) =>
    memsy.awaitIndexing({ documentIds: ids(n) } as any, "conv-1-q0-run1", onProgress);

  test("makes no call when there is nothing to wait for", async () => {
    await wait(0);
    expect(calls).toHaveLength(0);
  });

  test.each([[1, [1]], [500, [500]], [501, [500, 1]], [1200, [500, 500, 200]]])(
    "polls %p ids in batches of at most 500",
    async (n, sizes) => {
      handler = (_p, body) => done(body);
      const seen: any[] = [];
      await wait(n as number, (p: any) => seen.push(p));
      expect(to("/status").map((c) => c.body.event_ids.length)).toEqual(sizes as number[]);
      expect(to("/status").flatMap((c) => c.body.event_ids)).toEqual(ids(n as number));
      expect(seen.at(-1).completedIds).toHaveLength(n as number);
    },
  );

  test("keeps polling while a later batch is pending", async () => {
    handler = (_p, body, nth) =>
      nth === 2
        ? { body: { completed_ids: [], failed_ids: [], pending_ids: body.event_ids } }
        : done(body);
    await wait(501);
    expect(to("/status")).toHaveLength(4);
  });

  test("a 5xx midway starts the round again without counting ids twice", async () => {
    handler = (_p, body, nth) => (nth === 2 ? { status: 503 } : done(body));
    const seen: any[] = [];
    await wait(501, (p: any) => seen.push(p));
    expect(to("/status")).toHaveLength(4);
    expect(seen.at(-1).completedIds).toHaveLength(501);
  });

  test("a refused connection is retried", async () => {
    const real = globalThis.fetch;
    let n = 0;
    globalThis.fetch = ((...a: Parameters<typeof fetch>) =>
      ++n === 1 ? Promise.reject(new Error("socket closed")) : real(...a)) as typeof fetch;
    try {
      handler = (_p, body) => done(body);
      await wait(1);
      expect(n).toBe(2);
    } finally {
      globalThis.fetch = real;
    }
  });

  test("a connection dropped while reading the reply is retried", async () => {
    const real = globalThis.fetch;
    let n = 0;
    globalThis.fetch = (async (...a: Parameters<typeof fetch>) => {
      const res = await real(...a);
      if (++n === 1) res.json = () => Promise.reject(new Error("socket closed"));
      return res;
    }) as typeof fetch;
    try {
      handler = (_p, body) => done(body);
      await wait(1);
    } finally {
      globalThis.fetch = real;
    }
  });

  test.each([[401], [422], [429]])("stops at once on %p", async (status) => {
    handler = () => ({ status: status as number });
    await expect(wait(1)).rejects.toThrow(`Status check failed: ${status}`);
  });

  // Core lists ids it has no record of in unknown_ids, not in pending_ids.
  const unknown = (body: any): Reply => ({
    body: { completed_ids: [], failed_ids: [], pending_ids: [], unknown_ids: body.event_ids },
  });
  test("waits for an event core doesn't know yet", async () => {
    handler = (_p, body, nth) => (nth === 1 ? unknown(body) : done(body));
    await wait(3);
    expect(to("/status")).toHaveLength(2);
  });
  test("stops when an event stays unknown", async () => {
    memsy.unknownEventsTimeoutMs = 500;
    handler = (_p, body) => unknown(body);
    await expect(wait(3)).rejects.toThrow("no record of 3 of 3");
  });

  test("stops when events failed to index", async () => {
    handler = (_p, body) => ({ body: { completed_ids: [], failed_ids: body.event_ids, pending_ids: [] } });
    await expect(wait(3)).rejects.toThrow("3 of 3 events failed to index");
  });
});

describe("search", () => {
  const hit = (reranker_used?: boolean) => ({ id: "m", content: "x", score: 1, metadata: { reranker_used } });
  const search = () => memsy.search("where?", { containerTag: "conv-1-q0-run1", limit: 10 } as any);
  const reply = (...rounds: unknown[][]) =>
    (handler = (_p, _b, nth) => ({ body: { results: rounds[Math.min(nth, rounds.length) - 1] } }));

  test("asks for this conversation's memories with their source events", async () => {
    reply([hit(true)]);
    expect(await search()).toHaveLength(1);
    expect(calls[0].body).toEqual({
      query: "where?",
      actor_id: "conv-1",
      limit: 10,
      threshold: 0.3,
      include_source_events: true,
    });
  });
  test("accepts no results without retrying", async () => {
    reply([]);
    expect(await search()).toEqual([]);
    expect(calls).toHaveLength(1);
  });
  test("uses the second try when only the first was unreranked", async () => {
    reply([hit(false)], [hit(true), hit(true)]);
    expect(await search()).toHaveLength(2);
  });
  test.each([[false], [undefined]])("fails after two unreranked tries (reranker_used: %p)", async (used) => {
    reply([hit(used as boolean)]);
    await expect(search()).rejects.toThrow("without reranking twice");
    expect(calls).toHaveLength(2);
  });
  test("reports an http error", async () => {
    handler = () => ({ status: 500 });
    await expect(search()).rejects.toThrow("Search failed: 500");
  });
  // Core turns reranking off for 30 s after 3 timeouts in a row, so a retry
  // milliseconds later meets the same state.
  test("waits before the second try", async () => {
    expect(new MemsyProvider().rerankRetryMs).toBeGreaterThan(30_000);
    memsy.rerankRetryMs = 300;
    reply([hit(false)], [hit(true)]);
    await search();
    expect(calls[1].at - calls[0].at).toBeGreaterThanOrEqual(290);
  });
});

describe("answer prompt", () => {
  const prompt = (memories: any[], date?: string) =>
    (MEMSY_PROMPTS.answerPrompt as any)("When did it happen?", memories, date) as string;
  const mem = (metadata: any, content = "It happened.") => ({ content, score: 1, metadata });

  test.each([
    [{ observed_at: "2023-05-07T23:59:00Z" }, "[1] (7 May 2023)"],
    [{ effective_from: "2023-05-01T00:00:00Z" }, "[1] (1 May 2023)"],
    [{ effective_from: "2023-05-07T01:00:00Z", observed_at: "2023-05-07T20:00:00Z" }, "[1] (7 May 2023)"],
    [
      { effective_from: "2023-05-01T00:00:00Z", observed_at: "2023-05-07T00:00:00Z" },
      "[1] (event: 1 May 2023; said: 7 May 2023)",
    ],
    [{}, "[1] (unknown date)"],
  ])("labels %p as %p", (metadata, label) => {
    expect(prompt([mem(metadata)])).toContain(label);
  });

  test("gives the same dates in any timezone", () => {
    const code = `import {MEMSY_PROMPTS as p} from ${JSON.stringify(join(ROOT, "memorybench/src/providers/memsy/prompts.ts"))};
      console.log(p.answerPrompt("q",[{content:"c",metadata:{observed_at:"2023-05-07T00:30:00Z"}}]))`;
    for (const TZ of ["America/Los_Angeles", "Asia/Kolkata", "Pacific/Auckland"]) {
      const out = Bun.spawnSync([process.execPath, "-e", code], { env: { ...process.env, TZ } });
      expect(out.stdout.toString()).toContain("(7 May 2023)");
    }
  });

  test("keeps retrieval order and lists a shared source event once", () => {
    const ev = { event_id: "e1", kind: "user_message", content: "RAW TURN", ts: "2023-05-07T00:00:00Z" };
    const text = prompt([mem({ source_events: [ev] }, "first"), mem({ source_events: [ev] }, "second")]);
    expect(text.indexOf("first")).toBeLessThan(text.indexOf("second"));
    expect(text.split("RAW TURN")).toHaveLength(2);
  });

  // "last week" in a raw turn can only be resolved from the date it was said.
  test("dates the raw conversation turns", () => {
    const ev = { event_id: "e1", kind: "user_message", content: "I went last week", ts: "2023-06-09T00:00:00Z" };
    expect(prompt([mem({ observed_at: "2023-05-07T00:00:00Z", source_events: [ev] })])).toContain("9 June 2023");
  });

  test("mentions today's date only when the benchmark gives one", () => {
    expect(prompt([])).not.toContain("Today's date is");
    expect(prompt([], "2023/05/30")).toContain("Today's date is 2023/05/30");
  });

  test.skipIf(!existsSync(DATA))("contains no LoCoMo speaker names", () => {
    const names = JSON.parse(readFileSync(DATA, "utf8")).flatMap((c: any) => [
      c.conversation.speaker_a,
      c.conversation.speaker_b,
    ]);
    const words = new Set(prompt([]).split(/\W+/));
    expect(names.filter((n: string) => words.has(n))).toEqual([]);
  });
});

describe("judge", () => {
  test("memsy does not override it", () => {
    expect(MEMSY_PROMPTS.judgePrompt).toBeUndefined();
  });
  test.each([["temporal"], ["multi-hop"], ["single-session-preference"], ["knowledge-update"]])(
    "%s uses memorybench's own prompt",
    (questionType) => {
      const input = { question: "Q?", questionType, groundTruth: "GT", hypothesis: "H" };
      const built = buildJudgePrompt({ ...input, providerPrompts: MEMSY_PROMPTS } as any);
      expect(built).toBe(buildJudgePrompt(input as any));
      expect(built).toStartWith(getJudgePromptForType(questionType));
    },
  );
});

describe("patches", () => {
  test("gpt-6-luna is known and gets no temperature", () => {
    expect(getModelConfig("gpt-6-luna")).toMatchObject({ id: "gpt-6-luna", supportsTemperature: false });
  });

  test.skipIf(!existsSync(DATA))("LoCoMo has its 1,540 scored questions and every caption reaches ingest", async () => {
    const bench = new LoCoMoBenchmark();
    await bench.load();
    const questions = bench.getQuestions();
    const byType: Record<string, number> = {};
    for (const q of questions) byType[q.questionType] = (byType[q.questionType] ?? 0) + 1;
    expect(byType).toEqual({ "multi-hop": 282, temporal: 321, "open-domain": 96, "single-hop": 841 });

    const first = new Map(questions.map((q) => [q.questionId.replace(/-q\d+$/, ""), q.questionId]));
    for (const [conv, qid] of first) {
      await memsy.ingest(bench.getHaystackSessions(qid), { containerTag: `${conv}-q0-run1` } as any);
    }
    const turns = JSON.parse(readFileSync(DATA, "utf8")).flatMap((c: any) =>
      Object.entries(c.conversation)
        .filter(([k, v]) => /^session_\d+$/.test(k) && Array.isArray(v))
        .flatMap(([, v]) => v as any[]),
    );
    const expected = turns.map((t: any) =>
      t.blip_caption
        ? `${t.speaker}: [${t.speaker} shared an image: ${t.blip_caption}] ${t.text}`
        : `${t.speaker}: ${t.text}`,
    );
    expect(expected.filter((c: string) => c.includes("shared an image")).length).toBeGreaterThan(1000);
    const got = sent().map((e) => e.content).sort();
    expect(got).toHaveLength(expected.length);
    expected.sort();
    expect(got.filter((c, i) => c !== expected[i]).slice(0, 3)).toEqual([]);
  });

  // A long-lived process (the MemoryBench UI) that ingests anything before the
  // LoCoMo file is downloaded must not remember "no captions" for later runs.
  test("captions load once the LoCoMo file appears", async () => {
    const code = `
      import { mkdirSync, writeFileSync } from "fs";
      import { MemsyProvider } from ${JSON.stringify(join(ROOT, "memorybench/src/providers/memsy/index.ts"))};
      const p = new MemsyProvider();
      await p.initialize({ apiKey: "k", baseUrl: "http://localhost:${server.port}" });
      const s = (id) => [{ sessionId: id, messages: [{ role: "user", content: "look", speaker: "Ann" }],
        metadata: { date: "2023-05-07T00:00:00Z" } }];
      await p.ingest(s("other-session_1"), { containerTag: "other-q0-r" });
      mkdirSync("data/benchmarks/locomo", { recursive: true });
      writeFileSync("data/benchmarks/locomo/locomo10.json", JSON.stringify([{ sample_id: "conv-1",
        conversation: { session_1: [{ speaker: "Ann", text: "look", blip_caption: "a red kite" }] } }]));
      await p.ingest(s("conv-1-session_1"), { containerTag: "conv-1-q0-r" });`;
    const run = Bun.spawn([process.execPath, "-e", code], { cwd: mkdtempSync(join(tmpdir(), "memsy-")) });
    await run.exited;
    expect(sent()).toHaveLength(2);
    expect(sent()[1].content).toContain("a red kite");
  });
});
