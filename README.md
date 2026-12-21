# Memsy Benchmark

Memsy adapter and runner for the [MemoryBench](https://github.com/supermemoryai/memorybench) evaluation suite.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

## Results

Evaluated on the full **LoCoMo** dataset (1,540 questions). Judge and answerer: `gpt-4.1-mini`.

| Run | k | Accuracy | Hit@10 | MRR |
|-----|--:|--------:|-------:|----:|
| [em0q](results/history/memsy-locomo-20261028-em0q/report.json) | 10 | **91.10%** | 96.04% | 0.9028 |
| [py2k](results/history/memsy-locomo-20260909-py2k/report.json) | 10 | 90.19% | 95.52% | 0.8937 |
| [cdyi](results/history/memsy-locomo-20260408-cdyi/report.json) | 10 | 88.90% | 95.97% | 0.9089 |
| [2n68](results/history/memsy-locomo-20260428-2n68/report.json) | 20 | 88.83% | — | — |
| [rik3](results/history/memsy-locomo-20260505-rik3/report.json) | 20 | 88.12% | — | — |
| [ho8o](results/history/memsy-locomo-20260626-ho8o/report.json) | 20 | 88.82% | — | — |
| [9984](results/history/memsy-locomo-20260627-9984/report.json) | 25 | 90.84% | — | — |

Full breakdown by question type, retrieval quality, and latency: [results/BENCHMARK_RESULTS.md](results/BENCHMARK_RESULTS.md).

**Reference (mem0):** 91.10% with GPT-4.1 mini and 10 memories, vs mem0's 91.56% with GPT-5 and 200. mem0's score, models, and retrieval depth are from [their own published results](https://github.com/mem0ai/memory-benchmarks/blob/4b61c5d/results/platform/locomo_results.json) (1410/1540 = 91.56%, GPT-5 as answerer and judge, `top_200`, pinned to commit `4b61c5d`). Both sides of that comparison come from a committed artifact. See [results/BENCHMARK_RESULTS.md](results/BENCHMARK_RESULTS.md) for the sourcing notes and caveats.

## Quick start

```bash
# 1. Configure env
cp .env.example .env
# Fill in MEMSY_API_KEY and OPENAI_API_KEY in .env

# 2. One-time setup (clones MemoryBench, injects adapter, installs deps)
./setup.sh

# 3. Run benchmark
./run.sh 5        # 5 questions (standard)
./run.sh 1        # 1 question  (smoke test)
```

Get your Memsy API key at **[app.memsy.io](https://app.memsy.io) → Settings → API Keys**.

**Against a local memsy-core**, start core with a Cohere key and a 5-second rerank timeout. Core's default (0.5 s) is tuned for live traffic; under benchmark load reranking times out and search silently falls back to unreranked results. The adapter refuses those: a search that comes back unreranked is retried once after 35 seconds (core turns reranking off for 30 seconds after repeated timeouts). If that also fails, the run stops with `Search returned without reranking twice`; resume it with the same `RUN_ID`.

```bash
COHERE_API_KEY=<key> MEMSY_RERANK_TIMEOUT_SECS=5 uv run uvicorn memsy.http.api:app --port 8003
```

The answering and judge models default to `gpt-6-luna`; override with `ANSWER_MODEL=… JUDGE_MODEL=… ./run.sh 5`.

The adapter has tests that need no API keys. After `./setup.sh`: `bun test ./tests/`.

For the full guide — configuration options, troubleshooting, manual commands — see [BENCHMARKING.md](BENCHMARKING.md).

## Repo layout

```
benchmark/
├── adapter/          # Memsy provider for MemoryBench (index.ts, prompts.ts)
├── patches/          # Patches applied to MemoryBench at setup time
├── results/          # Saved benchmark runs and history
├── tests/            # Adapter tests (bun test ./tests/)
├── memorybench/      # Cloned by setup.sh (gitignored — not committed)
├── setup.sh          # One-time setup script
├── run.sh            # Benchmark runner with result logging
└── BENCHMARKING.md   # Full how-to guide
```

## How it works

`setup.sh` clones [supermemoryai/memorybench](https://github.com/supermemoryai/memorybench), copies the Memsy adapter from `adapter/` into it, applies the patches from `patches/`, and installs npm dependencies. `run.sh` then drives the benchmark and appends results to `BENCHMARK_HISTORY.md`.

## License & acknowledgements

This project is licensed under the [MIT License](LICENSE).

It depends on and patches [MemoryBench](https://github.com/supermemoryai/memorybench) by [supermemory](https://supermemory.ai) (MIT © 2025 supermemory). See [NOTICE](NOTICE).

---

[memsy.io](https://memsy.io) · [Docs](https://docs.memsy.io) · [Get started](https://app.memsy.io)
