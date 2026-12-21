---
name: search
description: Search ranking tiers, the BM25 relevance tail, and the opt-in llama.cpp embedding channel for src/tools/code.
category: architecture
priority: 7
keep_updated: true
---

# Search ranking

`search` is layered, and a lower layer never displaces a higher one: exact name, name prefix, name substring,
doc comment (all query tokens, any order), literal **comment text no declaration owns**, literal **body text**, then
the **relevance tail** — BM25 always, embeddings when enabled — then fuzzy identifier matching. Tail rows carry
`[related]` and a footer saying they were ranked, not matched; body rows carry `[body]` and comment rows say
`comment`, both exact evidence. A comment row is **file**-granular: it quotes the matching line because `show` cannot
return prose, and its span is what `read` wants. Doc comments are never duplicated as comment rows — they are
already in the owning declaration's head vector — and a `kind` filter drops comment rows, which have no kind.

The tool is still declaration-granular, so line-level work stays with `bash` + `rg`: regex, counts, `-C` context,
config, logs, prose outside a parsed language, and any file `outline` does not parse.

With no strong lexical hit the related rows **lead** (`leadsWithRelated`), which is measured, not incidental: a doc
tier that saw every content word *somewhere* is not an answer. The leading page still keeps one slot for the
strongest literal row (`relatedLedPage`): a full `TAIL_ROWS` of guesses otherwise pushes a query's only literal match
onto the next page, so the caller reads `# more:` pointing at the one row that was evidence.


Narrowing is a parameter, not an action. `path` is a literal file/directory or an rg-style pattern: the literal
prefix bounds discovery, the walker applies the pattern so the 2k cap counts matches, a slash pattern is anchored,
and a slash-free one matches the basename at any depth.
`kind` keeps one declaration kind for `search`/`digest` and one occurrence class for `usages`. `within` keeps one
file's direct imports — or, with a `dependents:` prefix in the same string, its direct importers (`scope.ts`). A
relative anchor is resolved against the literal prefix of `path` first, and against the cwd only when the documented
reading is missing (a cwd-relative path that resolves there is accepted, and the footer says `(relative to cwd)`);
when neither resolves the error names both readings. `within` has no depth knob,
always keeps the anchor in scope (even when the pattern excludes it), and intersects rather than replacing the tree
filters; its resolution index covers the whole discovered root, so with an active pattern it performs a second
unfiltered walk and a neighbour hidden by the pattern still counts as an edge and is reported as outside the
searched path in the `# within:` footer, which the header also carries (`in src within imports of …`) because the
header is read before the footer. Edges are the `deps` graph one hop deep, and the
scope narrows what is searched/ranked, not the discovery-and-parse work — except in one direction: a `within` call
makes `usages` parse the whole searched root instead of the symbol-narrowed candidate set, because a dependent that
imports the anchor without naming the queried symbol is exactly the file the candidate grep never returns (that bug
reported `2 files` where `deps` reported twelve; `search` always parsed the root). Both run after discovery, so
confinement and ignore rules
are unchanged, and both add a `# filter:` line that names the filter and appends a hidden count when it removed
rows — a shrunken total that reads as "nothing matched" is the failure they exist to prevent. The line appears even
when nothing was hidden, because a scoped result must not read as the whole tree. A filtered query also feeds the filtered rows to the tail gates, so the related
channel searches inside the filter rather than around it; a kind filter in `digest` renders matches flat, without
ancestor lines.

The tail runs on every query, and only two shapes skip it: a fuzzy identifier match (an identifier typo is precise
evidence, a relevance guess is not) and a one-character query (a substring request, not a question). It used to be
gated on the literal row count because a query embedding cost 0.6–3 s; at 51–69 ms warm there is no cost reason to
skip it, and the literal pass cannot see what it missed. A strong lexical hit still leads the page — related rows
decorate rather than displace it. `leadsWithRelated` decides placement; every related row is fused with BM25 by
reciprocal rank fusion (`k = 60`), which is where the measured gain came from — the channels' score scales never
have to agree.

**The tail is floored per channel.** A sorted list is not a ranking: taking positions 1–8 printed seven token-sharing
rows under a query with one real answer. `aboveFloor` (`semantic/rank.ts`) keeps rows within `RELATED_FLOOR_RATIO`
(0.65) of the list's **own** top score, applied before fusion — a ratio, because BM25 and cosine scales are
incomparable. The dense channel additionally takes an absolute `DENSE_FLOOR` (0.5), one number for every profile.
Measured on the shipped Qwen3 GGUF through llama.cpp at Q8_0 over 9,188 head vectors of this repo's `src`: six
queries whose answer is absent top out at 0.420–0.540, six whose answer is present at 0.690–0.851, so 0.5 sits in the
gap; the old ORT-era gemma table (0.680 for an absent answer) is *not* evidence about the shipped GGUF and is why the
value is not inherited per runtime. Rows either floor removes are not counted or labelled.

**The score survives to the row, as an integer percentage — but only when it is a similarity.** `ScoredDeclaration`
carries `score` **and `scale`** (`bm25` | `cosine` | `rrf`), and `confidencePercent` (`search.ts`) prints a number for
`cosine` only: 0.71 is 0.71 of similarity whatever else the result contains (0.71 → `71%`). BM25 is unbounded and
moves with the corpus and the query, and a fused RRF sum (~0.02) is a rank position; dividing either by the best row
in the same result makes the top row `100%` by construction — the exact tautology `[related 100%]` showed on `docs`,
where the tree had no dense vectors and the tail fell back to BM25. Those rows print a bare `[related]`, and the
`# related:` footer says whether the ranking was cosine or BM25/fusion. One scale per page is the invariant: the tail
is dense-only, lexical-only, or fused, never a mix. Rows are grouped by file, so a page descends *inside* each block
and its blocks are ordered by their best row: a later block can start above the previous block's last percentage, and
that is the grouping rule, not an anomaly in the scores. Attaching a cosine to a fused row was rejected for that
reason (RRF can rank a lower-cosine row above a higher one). An exact channel (`[doc]`, `[body]`, a name match)
carries no percentage either. Any change to the ranker's return type must keep both fields attached, and test doubles
must supply them.

## Literal body text

`body.ts` scans `declaration.bodyRange` for the query's content tokens and reports the **innermost** declaration that
contains them (`innermostOnly` drops an outer match whose range holds a kept one), one row per declaration with an
evidence line and an occurrence count. It is literal, so it ranks above `[related]` and below `[doc]`.

- **Shape gate.** Two or more whitespace-separated words. One word is an identifier question and would flood on
every body that mentions it; `usages` answers that case.
- **Markdown excluded.** A memory's prose is already its doc text; a body row would restate the section the doc
  tier found.
- **Caps.** `BODY_ROWS` (20) when the name/doc pass found fewer than three rows and no doc match, else
  `BODY_ROWS_WHEN_LED` (3), with a footer naming the withheld count. The cap is a token budget, not an evidence gate — a body scan has already run by then.
- **Cost is dominated by yields, not by the scan.** Measured on this repo (361 files, 3.4 MB under `src`): ~10–12 ms
  per fresh query, adding ~12 ms to a warm text search. Yielding every 8 files made the channel ~50 ms, because the
  per-file scan is microseconds and `setImmediate` was most of the time; the interval is 64 files, safe because a
  file is capped at `MAX_FILE_BYTES`. The other half was lowercasing every declaration body again — the file's
  lowercased text is sliced instead, with a length check that falls back when a case mapping would shift offsets.
- **Cache.** Per-file hits sit in a `WeakMap<ParsedFile, Map<query, BodyHit[]>>` like the lexical hits, so a cached
parse tokenizes once and pagination is free.

## BM25

`semantic/bm25.ts`: camel/acronym/digit tokenization plus a small English stoplist, `tf = 3·name + doc +
signature`, `k1 = 1.2`, `b = 0.75`, length normalization over doc tokens only. Header/definition pairs collapse
to the definition via `pairKey`. Per-file token counts live in a `WeakMap<ParsedFile, …>`; document frequencies
are recomputed per call. Ordering is deterministic (score, path, line, name), which is what the snapshot tests
rely on.

## Body chunks

`semantic/chunks.ts`. A head vector embeds `doc + inline body comments + signature` (`text.ts`, text version v4); the
code itself is only reachable through chunks. A body of at least `CHUNK_MIN_CHARS` (800) is split at its **direct child
declarations** first, packed to a 1,600-character target, and a single block above 2,400 is cut at line boundaries with
8 lines of overlap. Each chunk text is `title: <path> | text: <kind> <qname> (§i/n) <signature>. <body>`, keyed by
its own content hash, so editing one region invalidates one chunk. At most 12 chunks per declaration: adjacent chunks
merge to get there, and only an already-maximal set loses its tail.

- **The live set is heads + chunks.** `planEmbeddings` and `liveEntryKeys` both enumerate `entriesOf`; `refresh.ts`
  scans `liveEntryKeys`. A head-only live set makes a prune delete every chunk vector, and a head-only scan calls a
  body-only edit "current" (the head text does not change when a statement does).
- **Determinism is a version property.** Search recomputes keys from the current parse, so the plan policy (thresholds,
  header format, overlap) belongs to `EMBED_TEXT_VERSION`. Change either without a bump and stored vectors silently
  stop matching.
- **Ranking is best-vector.** A declaration scores as the max of its head and chunk cosines; the winning chunk travels
  on `RankedDeclaration.chunk` and renders as `§i/n :start-end` under the `[related]` row, which is the span to `read`.
- **Cost.** On this repo `src` (≈8.7k declarations) chunks add ≈1.2k entries (+14%) and ≈1.8 MB of chunk text; planning
  is ~22 ms once per parse, cached per `ParsedFile` like the BM25 entries; a chunked child collapses to its signature
  line in the parent, so a class chunk never re-embeds its methods. Memory and `docs` trees produce none.
  Chunk text is capped at `CHUNK_MAX_CHARS` plus its header, well inside the embedder's `MAX_TEXT_CHARS` cap.

## Embedding channel (opt-in)

Model alternatives, their export recipes and their measured cost and quality are in `models.md`; the incumbent
survived on "good enough", not on a measured lead over the alternatives.

Invisible when it works: `SEMANTIC_HINT` ("`/outline on` downloads a ~700 MB model…") rides on tail rows only
while the channel is off or declined, and `prepareSemantic` passes `hint: undefined` in hybrid. So a hybrid search
shows nothing but the ordinary `[related]` footer, and an agent cannot tell from output whether embeddings ran —
which is why the tool guide names the tail and does not claim literal-only matching.

Fully dynamic: **no npm dependency**. Pinned, SHA-256-verified artifacts are downloaded into
`<agent-dir>/pi-coder/outline/semantic/`, never into `node_modules` (pi's `git clean -fdx` would delete them).
**Since 2026-11-13 the runtime is llama.cpp, not ONNX Runtime** (see `models.md` for why): one GGUF that carries its
own tokenizer plus a pinned release tarball, ~700 MB total for the default profile. `PI_CODER_OUTLINE_SEMANTIC=off|bm25|hybrid`
(default `bm25`), `PI_CODER_OUTLINE_MODEL=gemma|qwen3|lfm2` picks the profile, `/outline on|off|status|build|purge`,
and a one-time consent dialog at the first search of a session. `/outline build <path>` counts what is missing
before spending anything, asks for confirmation above 200 declarations or when the download is still needed, then
embeds with `buildConcurrency()` requests in flight (`PI_CODER_OUTLINE_WORKERS` overrides, four by default, one on a
CPU device). The build UI is a `CancellableLoader` (`Building embeddings for 12 files (42 left; estimate ~1 min)`,
with `esc cancels`) wired to an `AbortSignal`; Escape abandons in-flight requests and keeps published shards.
Background downloads and refreshes use the footer status entry instead.

**`llama-server` children, one per role** (`semantic/server.ts`). That is the whole engine: spawn with
`--embeddings -c 8192 -b/-ub 4096`, poll `/health`, POST `/v1/embeddings`, kill on idle (5 min) and on `process.exit` —
an orphan holds hundreds of MB of VRAM, which happened once when driven by hand. **Queries keep a warm CPU server; the
build server is transient** — started for an import, killed when it ends, so VRAM is borrowed only while a build runs
(measured: 1.76 GB appears and disappears around an import; free VRAM 2.43 → 0.67 → 2.43 GiB). Defaults are
`query=cpu`, `build=auto`; `PI_CODER_OUTLINE_QUERY_DEVICE`/`PI_CODER_OUTLINE_BUILD_DEVICE` set a role, the blunt
`PI_CODER_OUTLINE_DEVICE` pins both. A Vulkan start that fails on allocation retries on the CPU for that build, and a
background refresh is pinned to the CPU in `semantic/index.ts`. Mixing backends is safe: same weights, CPU-vs-Vulkan
cosine 0.9994–0.9998 for the same text, and entry keys are text hashes.
llama.cpp has no in-process binding worth shipping and its server speaks OpenAI's shape, so the child is the
supported interface, not a workaround. **Device selection is a probe**: the Vulkan bundle is unpacked and asked
`--list-devices`; llvmpipe/swiftshader-only falls back to the CPU bundle
(`PI_CODER_OUTLINE_LLAMA_SERVER` replaces the binary for tests, keeping the requested device). A GPU server is always
pinned to **one** Vulkan device — `-dev VulkanN -sm none`, the id taken from the listing's `VulkanN` rows (non-Vulkan
rows such as `ROCm0` are ignored) by most free VRAM or from `PI_CODER_OUTLINE_VULKAN_DEVICE`. Leaving it unpinned
makes llama.cpp offload to every visible device and split layers across them (`--split-mode layer`), which on a
multi-GPU machine pipelines the 640 MB model over PCIe and is *slower* than a single card. A CPU server is pinned with
`-dev none -ngl 0`: `-ngl 0` alone still selects a GPU device and builds the context with its backend, and `-dev CPU`
is not a valid device name. Bundled binaries are probed and spawned without `LD_LIBRARY_PATH` because it overrides
the release's `RUNPATH=$ORIGIN`: a host llama.cpp build there would inject its GPU backends, making the probe see
`ROCm0` while hiding `VulkanN`, and mapping `libggml-hip.so` and opening `/dev/kfd` even under `-dev none`.
Replacement binaries keep the environment. Only linux-x64 has a measured bundle, so other platforms are BM25-only — the ONNX path's
wasm fallback is gone and cannot come back (llama.cpp has no wasm build).

Consequences that shaped the rest: the model loads **once** instead of once per worker, so a build no longer
multiplies resident memory; the server **serialises** requests, so concurrency is queue depth, and a CPU build keeps
exactly one in flight so a background refresh cannot park itself in front of a query; and the **parent writes the
shards** (`indexDir/shards/<shard>.bin`, float32 in key order), which is why query and build share one code path.
Text is capped at `MAX_TEXT_CHARS` (12,000 characters ≈ 3,000 tokens) rather than 1,024 token ids.

Index (`semantic/store.ts`): namespace = `sha256(source.kind \0 root \0 modelId \0 textVersion)`, so container
and host views never share vectors; entry key = hash of the embedded text, never path or mtime; one shard per
source file per build, so a rebuild appends and pruning deletes orphans. Width is outside that key chain: the
namespace hash has no `dims`, so the exact and the ancestor lookups both verify `header.dims === profile.dims`, and a
vector whose length differs from the query vector is counted as missing instead of scored, because `cosine`
truncates with `Math.min` rather than failing — a width mismatch would otherwise look like a plausible ranking.
Finished shards are appended to
`manifest.jsonl` itself (header line, then one line per shard) and `readManifest` replays it, so a killed build
keeps what it finished and later shards override earlier keys. A pruning build compacts the file once; incremental
refreshes only append, so the growing index is never rewritten. `builtAt` is reporting metadata only.

Search resolves the exact namespace first, then the longest **ancestor** build root (manifest headers record
`sourceKind` and `root`), so a subdirectory search uses an index built at the repo root. Legacy indexes without a
recorded root still rank but never refresh or report staleness; `/outline build` with nothing missing rewrites the
header to record it (no embedding). `SemanticSearch.dispose()` kills the warm child:
scripts and tests need it or they linger until the 5-minute idle timeout.

Freshness is automatic within a bound: a hybrid search counts the keys missing from the declarations it already
parsed and, at ≤64, schedules one build after returning results; single-flight is per model dir + namespace. Larger
drift is reported with a `/outline build <path>` hint, never started silently. `prune` is only safe when the
search's file set is the whole namespace root (`resolved.root === request.root && !truncated`), which is what the
`refreshCoversRoot`/`coversRoot` plumbing carries; a subdirectory search stays additive or it would delete the rest
of the index.

**The session-start/idle sweep exists now** (`src/tools/code/index.ts` `backgroundRefresh` + `semantic/idle-refresh.ts`).
It scans every indexed root of this project in the session's source kind at session start and five minutes after
`agent_settled`, and rebuilds only when the drift is under `IDLE_REFRESH_LIMIT` (2,000 declarations, CPU,
`refreshConcurrency()`); above it, it says so and names `/outline build`. It never prompts or downloads, so it does
nothing unless the mode is already `hybrid` and the artifacts are present. Lifecycle is the landmine: the pass is
single-flight, activity only disarms the timer (aborting mid-build throws away shards already written), and
`session_shutdown` **aborts** it, because the container or bwrap view it reads is being reaped. The runner must
never reject — see the container invariant in `sandbox/session-sandbox.md` — and the mode/artifact gates belong
inside the pass so a gated bail cannot clear a foreground `/outline build` status.

**Drift still only counts when the dense channel is reached.** The doc-tier gate means most queries never embed, so
outside the idle sweep a high-churn tree (memories rewritten outside git) drifts until the next idle pass.

**Dead keys compact themselves now** (2026-11-11). Growth is per edit, not per query: a refresh embeds only keys
the manifest lacks (`planEmbeddings` skips present ones), and it appends a shard per touched file while the old
shard with the old keys survives — 3,072 B per vector (768 × 4, measured exact) plus ~70 B of manifest per entry.
A root-covering search counts entries no live declaration claims and, when they pass `shouldCompact` (≥64 **and**
≥10% of live), schedules a prune-only build: jobs are empty, so no model, no parse — a manifest rewrite and a few
unlinks. Dead → live is a *set* difference, not `entries − liveKeys` (a wholesale replacement keeps the same count
and orphans every key; that bug shipped into the first draft and a test caught it). Still unbounded: a superseded
**namespace** is never removed — the v1 index was 42 MB left behind by the v2 bump — so a text-version or model
change costs a full new namespace and the old one needs manual deletion. **Pruning is root-scoped** — build a whole
root, never a hand-picked subset of its files. Embedding failures always degrade to BM25.

Measured end to end on this repo (1,502 declarations → 1,754 vectors, Qwen3 Q8_0): **18 s / 96.6 vectors per second on
a Vulkan device, 363 s / 4.8 on 8 CPU threads**; a warm query is **13 ms** on the GPU and 56 ms on the CPU after a
~0.8 s model load. An 11.3k-declaration tree is ~2 min on a GPU, ~40 on a CPU. The evaluation that chose the design is
in the session scratchpad's `embedding-experiment.md`: BM25 R@1 0.68, embeddings 0.73, RRF 0.68/R@3 0.91,
tiers+RRF 0.77/0.91.

## Markdown and memory trees

A heading is a declaration whose range runs to the next same-or-higher heading. Its **doc text is its own prose**
(from the end of the heading line to the next heading of *any* level) since 2026-11-11 / text version v2. That one
field feeds the doc tier, BM25, and `embedTextOf`, so a memory is findable by its content: doc tokens match in any
order, all required, so `Run npm install` hits a section whose prose says it, and a body phrase needs no contiguous
title match any more. Before v2 the doc range was unset and only heading titles were searchable — do not reintroduce
that; body text is the bulk of a memory.

**Doc tokens are stemmed, names are not** (`src/tools/code/stem.ts`, 2026-11-11). An inflected query used to miss a
comment that used the other inflection — the tier requires every token, and both sides compared literally. `stem`
does plurals,
`-ing`/`-ed`/`-ly`, doubled-consonant collapse (except `l`/`s`/`z`, so a doubled `l` survives) and Porter's
silent-`e` restore, then drops a final `e` unconditionally so `cache`/`cached`/`caching` share one stem. It is
applied in `docTokensOf` only: `literalTier` matches raw names (`list` ≠ `listing`), and BM25's query terms and
`tokenize` stay exact. Doc matching is a **token-set** test, not `text.includes(token)`: substring matching made
`page table` fire on `portable`, and a stem is not a substring of the word it came from.

Phrase adjacency is a tier promotion, not a filter: `contiguous` in `docTier` checks the normalized doc text for the
whole normalized query, and a *quoted* query (`"page table"`, detected in `parseQuery`) makes the phrase required.
`quotedForMessage` keeps the message from rendering the caller's quotes twice.

The doc tier's tokens come from `tokenize` in `semantic/bm25.ts`, stoplist included — not a second tokenizer. It
used to normalize-and-split with no stoplist, so every `the`/`from`/`why`/`do` in a natural-language query became a
*required* substring and the tier almost never fired: `strip comment markers from the doc text` returned 0 doc hits
and paid the tail while the same query minus two stopwords hit `declarationDoc` directly. One tokenizer, one notion
of a content word.

Deliberately *not* the section range: a parent whose doc were the whole section would repeat every subsection in
the doc tier, the BM25 document, and its vector. A heading with no prose before its first child gets no `docRange`
at all. Setext underlines are excluded from the prose; a fenced block is prose (it is searchable content). Markdown
skips the comment-marker stripping the code path uses, or `*` bullets and `**bold**` would be eaten.

`show` still prints a section exactly once: `sourceForDeclaration` renders a doc range only when it precedes the
declaration range, so Markdown's in-range prose is not duplicated.

**Frontmatter is a declaration** (`kind: "frontmatter"`, name `frontmatter`, range over the block, doc = the block),
added 2026-11-11 from a C++/HIP user's feedback report. Before it, a memory tree whose `description:` carried the
only mention of a phrase lost to plain `grep` on the channel search is supposed to win, and `[frontmatter]` rows did
not exist at all. Three consequences worth keeping: discovery must treat `frontmatter` as a *synthetic* name
(`SYNTHETIC_NAMES` in `discovery.ts`) because the word never appears in the file, so a grep-narrowed candidate list
finds nothing and `show frontmatter` reports "not found"; `declarationLine` prints the kind instead of the source
signature (the source is `---`); and search labels doc-tier hits on it `[frontmatter]` rather than `[doc]`.

Tier order (all of them, best first): exact name, name prefix, name substring, **body phrase**, **frontmatter
phrase**, **frontmatter tokens**, body tokens, approximate name, relevance tail. Frontmatter sits *below* a body
phrase on purpose: `keep_updated` is a token pair in 82 memory files, while the section documenting the field states
it in prose, and only the phrase tier can prefer the section. Putting frontmatter above everything made that query
return 82 identical rows.

Useful workflow: `search` a phrase, then `show` it (which returns the whole section) or `digest` the cluster — a
9-file compaction cluster maps in ~3.3 KB. Point `path` at a memory tree directly; `.pi/agent` also walks `git/`
clones and `node_modules` and hits the 2k-file discovery cap.

**The v2 text change invalidates the whole index**: `EMBED_TEXT_VERSION` is in the namespace hash *and* the header
check (`resolveIndex` rejects a manifest with a different `textVersion`). Code declarations also embed doc *and*
signature now, so nothing can be reused: ~515 declarations for the memory trees (≈5 min), 11.3k for this repo
(≈1 h, background). Until a rebuild, `search` degrades to BM25 + doc tier, which for memories is now the good path
anyway.

## Feedback round (vibes.cpp, 2026-11-11)

A C++23/HIP user filed nine defects after ~50 calls; the ones that were real and are now fixed:

- `show` hid every symbol after a long first body. Fixed in `format.ts` (`# omitted N more block(s) after this
  body` on the intra-block cut) plus a **legend** in `show.ts`: with more than one requested symbol, the header
  carries one `path:span · kind name` line per resolved group before any body, so nothing can look "not found"
  when it was merely not reached.
- `# next: offset=N` did not say how much was left, and the page step is set by characters, not lines. It now reads
  `# next: offset=19 · 111 of 130 body line(s) left · raise limit to fit more per call` (`BudgetedText` gained
  `first`/`shown`/`remaining`/`total`). The unit is named because `show`'s offset is a body-line index while other
  actions count output lines — the same suffix used to mean two things.
- The best hit could sit on page two with no signal: search now ends a cut page with
  `# more: 69 of 82 match(es) on later pages, next in <path>`.
- `usages` discarded a qualifier and matched the last name component only, so `CallList::attention_paged` mixed in
  calls through `Ops::attention_paged`. Occurrences inside the named type (or *declaring* it) now sort first and the
  rest are marked `[name-only]`. The declaration case needs `qualifiedNameHasParent`, because a definition sits at
  namespace scope and walking outward finds no enclosing type.
- `limit`'s floor was 800 characters — more than a "confirm this signature" call wants. It is 200 now.
- Frontmatter, phrase, and stemming are described above. The `[related]` label stayed, but its footer now says what
  ranked: term overlap plus embeddings when the index is warm, never "by name or doc comment".

Not changed, and why: `show` "cannot walk a body" is mostly a discoverability problem — `limit=20000` already
returns a 130-line body in one call, and the span in every header makes `read offset=start limit=n` the cheaper
route, so the fix was the tool description and the richer `# next` note rather than a new `lines` parameter (a
character budget still cuts it). Resuming a `digest` was already covered by `offset.test.ts`.

## Mode reporting, and why a hybrid index can look like BM25 (2026-11-11)

A user with `consent: enabled`, artifacts ready, and two index namespaces reported "it only does bm25", quoting
`/outline status` line `outline semantic: mode=bm25 consent=enabled`. **The line was the bug**: it printed
`semanticMode()`, which reads only `PI_CODER_OUTLINE_SEMANTIC` (default `bm25`), while `prepareSemantic` had been
using hybrid because consent was enabled. One function now decides, for both the search and the status line:
`effectiveSemanticMode()` in `semantic/config.ts` returns `{mode, source}` where source is `config` | `consent` |
`default`, and an explicit env value always wins (`off` included, which also overrides a stored consent).

The second half is the index identity: a namespace hash covers **sourceKind + root + model + textVersion**, and
`resolveIndex`'s ancestor scan skips manifests of another `sourceKind` on purpose (a container view and a host view
are not the same files). So an index built in a container session is invisible to a local one, the dense channel
returns nothing, and before the roots/initial-build work nothing said so. `/outline status` now lists each
namespace (`kind root · N vectors`) plus a `this session: …` line that either names the local index for the cwd or
says there is none and what to do. Any future "hybrid is on but results look lexical" report should start there —
after checking that the status line and `prepareSemantic` still call the same function.

## Dogfooding on the vibes tree (2026-11-11)

Reloaded, embedded `.pi/local/code-tree-tests/vibes/` (29 MB of vectors, `sourceKind: container`, 337 files), and ran
the tool against it. What worked with no change: legend + `# omitted` + `# next … line(s) left`, `# more: … next in
<path>`, the short parameter hint (`choose_splits(int64_t, int64_t)`), mixed `# not found:`, frontmatter counted apart
from doc text, quoted phrase on a real docs tree, and the round-3 boundary (`decode splits the window across blocks`
returns the right *file*'s declarations, never the body comment at `attention_decode.hip:713-735`).

Three defects the run found, all fixed:

- **`matchNote` fired on every multi-symbol request.** Asking for two different symbols produced "2 declarations match;
  use a qualified name or parameter types to select one, e.g." followed by a truncated eleven-parameter kernel
  signature. Ambiguity is *one selector* reaching more than one group, which is what `matchNote` now tests.
- **`[name-only]` was wrong for out-of-line member definitions.** `CallList::run_one` is defined at namespace scope in
  `call_list.cpp`, so no type declaration encloses its body and every call inside it was tagged `[name-only]` even
  though the caller asked about exactly that class. `matchesEnclosingType` now falls back to the innermost enclosing
  *scope*'s qualified name (`qualifiedNameHasParent`), same as the definition path already did.
- **`[name-only]` was also wrong for an occurrence that spells the qualifier.** `OpId::gemm` inside a free function is
  exactly what was asked for, but the enclosing declaration is not `OpId`, so every row was tagged `[name-only]`.
  `scanFile` now also counts the row text naming `<type>::` as a typed match; only rows that *do not* spell it stay
  marked, which is the widening the tag was meant to report.
- **A missing path surfaced `stat … ENOENT …`.** The tool-level catch now answers `# no such path: <path> · check the
  spelling, or digest its parent`; anything else still reports the raw message.

A second live pass after a reload confirmed all three fixes, and found that the missing-path fix needed one more
shape: a **container** session's `fs` error carries no `code`, only `stat /x: ENOENT: …` in the message
(`ContainerSessionError` from `failureFor`), so `failureText` matches the code *or* the message. Verified live: cold
hybrid search `tailMs` 2628 ms (wasm session start) — hence the new `/outline status` line, `native runtime: not
installed — wasm fallback; /outline on installs it`, which is the only place this was discoverable without reading a
timing footer.

Also: `/outline build` fabricated embeddings with the **wasm** runtime (`tailMs` 670 ms warm) because
`ensureArtifacts` runs the native download only when the *base* artifacts are missing, so an install that predates the
native work never gets it. `/outline on` re-runs `ensureArtifacts` and tops it up (48 MB). Worth remembering when a
tail still costs ~0.7 s per query after a reload.

## What a declaration costs to embed (2026-11-11)

An index entry is one **declaration**, never a file: `embedTextOf` composes `title: <path> | text: <kind> <name>. <doc>
<signature>`, truncated at 512 tokens. Cost is tokens × params, so it tracks text length, not file size:

- native, 4 threads: **77 ms** per declaration of `nlohmann/json.hpp` (mean 78 tokens), **138 ms** for a ~150-token
  declaration with a doc comment, ~25 ms for a short query.
- **Batching does not help**: grouping 4/8/16 texts into one `[B,T]` call is 0.62–0.74× *slower* than sequential
  (vectors identical, cosine 1.000000). Quantized matmul is bandwidth-bound; do not "optimize" the worker by batching.
- Parallelism is the lever: processes × threads, one inference at a time per process.

The build's serial bottleneck was **scheduling**: a job line is one source file, and a child embeds its lines in order,
so `nlohmann/json.hpp`'s 1587 declarations were one indivisible 123 s unit while the other child idled. `splitJobs`
(planner-side, `MAX_JOB_ENTRIES = 64`, shard suffix `-p<part>`) turns that into 25 balanced 4.9 s lines; the vibes root
now plans 390 lines over 9112 declarations. Shards are per line, not per file, so the manifest and pruning never see it.

## What hybrid adds, measured (2026-11-11)

Ran the real artifacts (native) on an 8-declaration fixture, since round-3 feedback could not test dense at all.
Answer: **almost nothing on rank, a lot on row count.** BM25 already ranked the right declaration first in every
answered case (a *tail* only needs partial term overlap; the doc tier is the one that needs every token). Dense's
observable effect is filling the tail to `TAIL_ROWS` (8), because it scores every declaration, where BM25 returned
one row.

Cosines are compressed into roughly 0.6–0.75 for this model: the best row for a query with *no answer in the corpus*
(0.680) outscores the seventh row of a query that has one (0.622). So **do not add an absolute cosine floor** — it
cannot separate relevance, and a relative margin would be one fixture's guess. The honest signals stay the tag, the
footer, and the row cap (which is why the remaining gates are evidence-shaped: a typo and a one-character query).

Body comments remain invisible to dense too: promoting the body comment into the adjacent doc block is what changes
the answer, which is the boundary the guide now states (round-3 item 1). Numbers and the table: `docs/outline-search.md`
under "Measured: what the dense channel actually adds".

**Frontmatter is counted apart from body doc text** in the summary (`N by doc text · M by frontmatter`), round-3 nit:
the row label said `[frontmatter]` while the header counted those rows as "doc text".

## Round-2 feedback (2026-11-11)

Three items from the second report (`src/tools/code/FEEDBACK_2.md`, which is itself indexed and wins the queries it
quotes — move it out of the repo root if that noise matters):

- **Parameter hints are compared after normalization** (`normalizeParameterType` in `format.ts`). `show X(std::int64_t,
  int)` used to be the only spelling that matched, because the hint was compared literally against
  `declaration.paramTypes`. Now namespace qualifiers (`std::`, `Foo::`), cv-qualifiers (`const`/`volatile`), and
  `&`/`*` decoration are stripped on both sides, so `int64_t`, `std::int64_t`, and `Address` vs `const Address&` all
  reach the same declaration. It is **language-agnostic** on purpose: adapters hand over whitespace-squeezed types
  (`constLayerPlan&`), which is why the keyword rule is a lookahead `(?:const|volatile)(?![a-z])` with two passes and
  not `\b…\b` — a word boundary never fires in `constLayerPlan`, and `\b` would also eat a type named `constant`.
  Dropping the namespace can conflate `A::Options` and `B::Options`; that is acceptable for a hint because the
  ambiguous case is reported as candidates, whereas a literal comparison answered "not found" for a symbol the tool
  could see.
- **A hint that matches no signature lists the real ones** (`signaturesForUnmatchedHints`), and it does *not* fall
  back to "show the only candidate": a wrong overload is worse than a miss, and `show-targeting.test.ts` encodes
  that. The note is `# hint: no signature matched "<raw>"; name: sig · sig`.
- **Every requested symbol reports its outcome.** `show query="a, b"` with only `a` resolving used to print `a`'s
  body and nothing about `b` — indistinguishable from "not reached". The mixed case now adds
  `# not found: b in <path>` (plus `# elsewhere` when the symbol lives in a sibling root), the same line the
  all-missing case already produced.

**Tail-gate cost, documented rather than fixed.** One doc or frontmatter row suppresses the `[related]` tail by
design, so a query whose words land in a `description:` returns one row instead of the section map. The workaround is
a scoped second call (`search path=<file>`), which is now in the guide and the README; spending a query embedding to
decorate a row that already names the right file is the worse trade.

## Roots and their indexes (2026-11-11)

`outline` was confined to the working directory while `read`/`grep`/`find` honoured the session's roots, so a
declared root answered "path is outside the working directory". `codeReadRoots` in `src/tools/code/index.ts` now
passes the same set (`getUserMemoryDirectory()` + `fileRootsForOperation(sandboxConfig.current, "read")`) into
`createCodeSource` → `LocalCodeSource`, whose `assertReadable` realpaths each declared root (an unreadable
declaration is skipped, not fatal) and expands `~` through `resolveInputPath`. The roots are read at call time, so a
config reload applies without a new session.

**Ancestor borrowing is what broke memory-tree indexing.** `resolveIndex` falls back to the longest ancestor index,
which is right for `src/a` under a built `src` and wrong for a tree the ancestor's own walk never included: a
gitignored `.pi/agent/memory` gets no vectors from the repo index, and the search then reported `missing` beyond
`AUTO_REFRESH_LIMIT` (64) or, with no index at all, `missing: 0` and no `refreshRoot` — so nothing was ever
scheduled and the tree stayed lexical forever. Now (`denseRanking` in `semantic/index.ts`):

- no index for the searched root → `initialBuild(request, declarationCount(request))`: `missing` = every candidate,
  `refreshRoot` = the searched root, `refreshCoversRoot` = true;
- a borrowed ancestor that holds **none** of the search's vectors → the same initial build for the searched root, so
  a 500-declaration memory tree never appends into the 11k repo namespace;
- an ancestor holding *some* vectors keeps the additive refresh;
- a namespace written by a model of another width (`hasIncompatibleIndex`) stays ignored — rebuilding under it would
  mix two vector spaces, and `/outline build` is the remedy.

`rank()` allows an initial build up to `INITIAL_BUILD_LIMIT` (20k declarations) instead of `AUTO_REFRESH_LIMIT`, and
`SemanticStaleness.initial` makes the notice say "indexing" rather than "refreshing". `SemanticDeps.initialBuildLimit`
is the test seam. Watch out: `initialBuild` must be given a **declaration** count, not `request.files.length` (that
bug shipped for one test run and showed `missing: 1` for a four-declaration tree).

## Measured latency

Measured 2026-11-11 on this checkout (warm session, `.state` state dir), with scratch scripts under the session
scratchpad (`measure-search.ts`, `measure-container.ts`, `measure-semantic.ts`, `measure-embed.ts`,
`measure-rank.ts`):

| phase | cost |
|---|---|
| literal search, warm cache | 9 ms (memory tree) / 23 ms (repo) |
| container fs op through a live dispatcher | 0.1 ms stat, 0.2 ms readFile — not a factor |
| cold parse of the repo (734 files) | ~2.0 s |
| `readManifest` replay, per tail search | **1.54 s** before the fix; now 15 ms first read, 0.2 ms cached |
| query embedding, warm wasm child | 0.61 s (cold child adds ~2.0 s) |
| whole tail rank | 2.15 s (memory) / 2.29 s (repo) before the fix; 0.62 s / 0.79 s after |

So a search that finds ≥3 names/doc comments is already ~25 ms; the 1–2 s cases are exactly the ones that fall
through to the tail. Batched searches serialize on the single embed child, so N tail searches cost N × the tail
cost.

**The tail runs on every query** (2026-11-14): the old `wantsTail` gate existed because a query embedding cost
0.6–3.2 s cold and 683 ms warm. At 51–69 ms warm the gate was removed rather than tuned — a doc hit no longer
suppresses the rows that would have followed it. A fuzzy typo and a one-character query are the only exclusions, both
because the request is not a question. `TAIL_MIN_LITERAL` and `wantsTail` no longer exist; do not reintroduce them.

Do not quote a probe query verbatim in a memory. The memory then becomes a doc hit for that query and outranks the
section that actually answers it (observed: a benchmark note ranked #2 for the question it was measuring).

**The 1.54 s was a quadratic replay, not I/O — fixed 2026-11-11.** `readManifest` replayed 664 shard lines
through `replaceShard`, which rebuilt the entire `entries` object per line (11,238 entries → ~7.4M property
copies). Measured: JSON.parse of the whole file 2 ms, the old replay 1585 ms, an in-place replay 2 ms. The store
now replays in place (`applyShardRecord` + a per-shard key list, so a replayed shard drops its own earlier keys
without scanning) and keeps exported `replaceShard` pure for its other call sites and the immutability test.

`readManifest` also caches the parsed manifest per directory, invalidated by a stat (exists/size/mtime/inode) of
all three files it reads, so `resolveIndex`'s per-search read costs 0.2 ms instead of re-parsing 784 KB. The
stamps are taken *before* the read, so a write that lands mid-read is picked up next call. Bounded at 8
directories and skipped above 100k entries; the cache hands out a shared object, so callers must treat the
manifest as read-only (all current ones copy with `{ ...manifest }` before writing).

After the fix, a warm tail search is 0.62 s (memory tree) / 0.79 s (repo) — dominated by the 0.61 s query
embedding, which is the model's own cost. A test replays a 1200×150-shard manifest, sized so the old replay
would time out.

**Every call now reports its own breakdown**, so this table is a starting point rather than the only view:
`details.timing` (and the `timing:` line the TUI renders under a result, which the text output never carries) has
`totalMs`, `sourceMs`, `semanticMs`, `discoverMs`, `parseMs`, `searchMs`, `tailMs`, `workMs`, plus `files`,
`cached`, `parsed`, `tooLarge`, `parseErrors`. `workMs` is the remainder, so the phases add up. Read that line
before theorizing: `parsed` > 0 is a cold parse, `all cached` with a high total is somewhere else, and `tailMs`
is the embedding channel. `parseMs` wraps `loadParsedFiles`, so on a fully cached call its few tens of ms are the
cache-key stat for every file (737 files ≈ 73 ms), not parsing.

**The tail also used to pay a cold model per search.** `prepareSemantic` builds a fresh `SemanticSearch` on every
search, and the runtime was a variable inside that factory, so each tail search spawned its own embedding child:
measured 2.5 s per search (1.9 s of model load every time) and one resident copy of the ~197 MB weights per
search until the child's idle timeout. The runtime is now module-level, shared per model dir
(`sharedEmbedRuntime`), which is what makes the documented "kept warm" behaviour true: the same query went
2.5 s → 0.64 s, cold 2.5 s only on the first tail search of a process (observed 704 ms warm in-session). The
timing line is what made this visible — `tail 2525` twice in a row.

**Superseded 2026-11-13 by llama.cpp** (`semantic/llamacpp.ts`, `server.ts`): everything from here to the end of this
section describes the ONNX Runtime that is no longer shipped, kept because its measurements are why each replacement
step happened and because a regression there would look the same. **Native ORT replaced wasm as the primary runtime**
(2026-11-11). `onnxruntime-web` cannot use threads in Node — its
thread pool bootstraps a `blob:` module import, which Node's ESM loader refuses (re-verified: `numThreads = 2` fails
session creation with `ERR_UNSUPPORTED_ESM_URL_SCHEME`), so it ran single-threaded and needed one process per core.
`onnxruntime-node`'s CPU binding takes real intra-op threads and is drivable *without* its JS layer: `initOrtOnce(3,
Tensor, true)` with `Tensor = {type, data, dims, location: "cpu"}`, `new InferenceSession()`,
`loadModel(path, {executionProviders, intraOpNumThreads})`, `run(feed, {sentence_embedding: null}, {})` — output
names come from `session.outputMetadata`/`inputMetadata`, not `inputNames`. That keeps the artifact at two files
(48 MB) instead of ~230 JS modules. Measured, same artifacts: query 673 ms → 27 ms (4 threads; 91 at 1, 30 at 16),
93-token document 1589 ms → 90 ms, session start 2.5 s → 0.2 s, RSS 767 MB → 486 MB, and **cosine 1.000000 against
wasm** — so swapping runtimes never invalidates an index and needs no `EMBED_TEXT_VERSION` bump. `semantic/native.ts`
holds the platform table (linux-x64 only; everything else falls back to wasm) plus the thread policy, and
`ensureArtifacts` downloads the pair best-effort after the wasm set so a failed native download cannot cost the
channel.

**A refresh must not starve a query.** (Under llama.cpp this is one shared queue, so the cap is stronger, not
weaker.) Separate children mean a refresh never *blocks* a query, but it competes for
cores: measured 2026-11-11 on 16 cores (`measure-contention.ts`), reference query 677 ms idle — 64 declarations at
1 worker 59 s, query +1%; 2 → 31 s, +3%; 4 → 17 s, +9%; 8 → 13 s, +20%. 512 declarations: 4 → 127 s, +9%; 8 → 71 s,
+71%; 16 → 65 s, +124%. Extra workers stop paying because each child loads ~1.85 s of model first (cold
`embedQuery` 2521 ms vs 675 ms warm). So a *background* refresh passes `maxWorkers: refreshWorkerCount()` =
`min(4, cores/2)` while explicit builds keep full scaling; the batch splitter already assigns files to the
least-loaded worker. Raising the serve child's 5-minute idle timeout, not round-robin across several serve
children, is what would remove the 2.5 s cold-tail pause — each extra serve child costs ~200–400 MB and never helps
sequential tool calls.

**One writer per namespace** (`semantic/lock.ts`, 2026-11-11). `writeManifest` publishes via a random-named temp file
plus `rename`, and journal replay skips a truncated last line, so *readers* were never at risk and never take the
lock. Writers were: each build reads the manifest once and publishes its whole in-memory view at the end, so a
search refresh, a foreground `/outline build`, and another session on the same root could interleave — losing each
other's shard records, and a pruning build deleting shard files the other just recorded (`readVectors` then treats
them as absent: silent vector loss). `buildIndex` now takes `build.lock` (pid + ownership token; taken over when the
pid is dead or the file is older than 2 h, which outlasts the ~1 h worst-case build) *before* reading the manifest
and releases it in a `finally`. A foreground build throws "another outline build is already running for this root";
a refresh checks `indexLockHeld` first and reports "not indexed" instead of scheduling a build that would bounce.
The temp-file name is `${pid}.${randomUUID()}` because `${pid}` alone collided for two in-process builds.

**Builds never had that defect and must not acquire it.** `EmbedRuntime.build` does not touch the serve child; it
spawns `--build` children, one worker per ~8 declarations capped by cores, each loading the model once for its
batch. So `buildIndex`'s `options.runtime ?? createEmbedRuntime(...)` coordinator is free (construction is lazy),
and `deps.runtime` exists for tests to inject a fake. Do not route builds through `sharedEmbedRuntime`: that would
couple them to a serve child that may have died. Manifest cost in the build path is now the same linear, stat-cached
`readManifest`; a pruning build rewrites the file, which changes the inode and invalidates the cache once.

## Targeted references

- `docs/outline-search.md` — the full design: tiers, artifact manifest, wasm constraints, index, build cost.
- `src/tools/code/semantic/*.ts` and `embed-worker.mjs` — bm25, rank, store, artifacts, runtime, worker.
- `test/tools/code/semantic-*.test.ts`, `test/tools/code/search-tail.test.ts` — no test downloads or loads the
  model; the fake runtime exercises build, fusion, and rendering.
