---
name: pipeline
description: "Two-stage compaction internals: projection-based stage-1 span, request parity (tool_choice, thinking level, sampling params), serializer, and the summary/details contract."
category: architecture
keep_updated: true
---

# Compaction pipeline

Detail companion to the `compaction` memory. Read pi's `docs/compaction.md` and
`dist/core/compaction/compaction.js` before changing any of this.

## Why core is replaced

Core serializes the summarized span (`serializeConversation`): `[Assistant thinking]:` **untruncated**, tool
results at a non-exported fixed 2000 chars, no overall budget — then sends it with `cacheRetention: "none"` and a
fresh `sessionId`, so all of that bulk is billed as fresh input.

## Stage 1 — native span read

`span-session.ts` builds the span from pi's own projection instead of copying entries into a new session.
`ctx.sessionManager.buildSessionProjection()` returns projected entries (source entry plus resolved messages after
context edits, newest checkpoint hoisted to index 0, rows older than the previous fold window dropped), and
`stageOneSpanEntries(projection, firstKeptEntryId)` slices it before the boundary's `sourceEntry.id`.
`cutMessages(span)` flattens the resolved messages and `convertToLlm(...)` yields the discarded span as **real
message objects** — previous checkpoint included, retained tail excluded. `sizingEntries(span.entries)` and
`fileOrderSizingEntries(projection.entries, branch)` map those same projected rows onto `SessionEntry`-shaped rows
with the resolved messages baked in for the count tiers and ledger. The request's system prompt is the one the parent's **last
request body** carried; its tool declarations are the `toolsAdded` pi handed to `context_with_system` just before
that body was serialized. Both are retained in memory (`parentPrompts` / `pendingTools` in `index.ts`);
`ctx.getSystemPrompt()`, `pi.getActiveTools()` and the span's own replay are only fallbacks, because none of them
is the parent's request. The split is load-bearing: the body has already applied `constrainedSampling` to each
tool schema and dropped the flag, so only the transcript capture can reproduce the tool block. A leading system
message the span itself replays is stripped and used as the next fallback, never sent twice. See `prefix-cache.md`
for why this is the whole cache question. Tools stay in the request — removing them would move the prefix — and the
prohibition on calling them is the instruction text, because `tool_choice` is not sent (below). There is **no
tool-call pruning in `native-request.ts`**: it never looks at `toolCall` parts, and any future pruning must be
measured against the reuse numbers in `prefix-cache.md`.

Both stages forward the session's thinking level as `reasoningEffort` (below). A
`toolCall` block in the response rejects the stage; a call the server leaves unparsed arrives as text and is
**not** detected. Each stage's reply is capped by the same formula, `summarizationBudgetTokens` —
`min(model.maxTokens, SUMMARIZATION_MAX_OUTPUT_TOKENS, window − request − margin)`, floored at `MIN_OUTPUT_TOKENS` —
where `request` is **that stage's own request** (stage 1: the system prompt, tool schemas, span and appended
instruction; the reduce: its serialized blob plus its own system prompt). A cap that binds discards a checkpoint
whole, so the cap must track the request rather than the session's fullness (see `sizing.md`, "the budgets behind
the fit test"). The 65,536 summary ceiling is the third term: `model.maxTokens` is sometimes the context window,
which made the cap the whole remaining window and rejected a live reduce (see `sizing.md`). Stage 1 is told it
is an intermediate, because a generous intermediate becomes a rival draft: measured before any cap existed, stage 1
wrote 3,207 tokens and the reduce then produced something *longer* than the material it was handed. That risk is
carried by the instruction and the report's ratio, not by a smaller cap.

## Stage 2 — serialized reduce

One bounded text-only call over `serializeConversationMinimal(span)` + stage 1's `<segment-checkpoint>`, plus
`<previous-summary>` **only when stage 1 did not run** (stage 1's instruction already carries it forward, so
feeding both invites a union of duplicates). Transcript-first on disagreement, checkpoint fills what compression
removed, and the output must be no longer than the checkpoint it was given — merge and drop, never concatenate.
The fallback branch calls the transcript "the span being folded away, a minimized part of the conversation rather
than all of it" — the retained tail is not in the request, and on the stage-1-failure route this sentence is the
reduce's only framing, so "the whole conversation" made it write as if the transcript ended the session. The
cap is 32,000 tokens (2026-11-14): at 12,000 a healthy span used ~98% of it and lost its oldest blocks, which
are the ones the checkpoint compressed hardest and the ones "prefer the transcript" cannot recover.

`overflow` **attempts** stage 1: it used to be skipped outright, on the reasoning that the live context provably
does not fit — true of the live context, false of a shorter prefix of it, which is what the cut walk looks for.

## Summary and details contract

`summary` = model text + `buildSupplementarySections()` (`## Verbatim Recent Requests`, `## Delegated Runs`,
`## Context Fold`, computed by `analyzeSpan` rather than recalled) + pi's
`<read-files>`/`<modified-files>` tail. The model is told to write pi's section skeleton **only** and to skip the
harness-owned ones, so `CompactionSummaryMessageComponent` and the `/agents` transcript keep rendering.

`## Context Fold` is the only place that tells a fresh reader what the **retained tail** is, and it must stay
deterministic: neither the reduce nor the summarizer ever saw those turns, so a model-written sentence cannot be
trusted to say they are pre-compaction history. Its line states the count, any dropped blocks, then that the
messages following the checkpoint were kept verbatim from before this compaction — newer than everything
summarized, older than the current turn, not summarized — and resume at `firstKeptEntryId`. Without that last
line the turns read as the checkpoint's continuation, which is what the reader sees positionally.

`details` = `{ version: 1, route, provider, model, readFiles, modifiedFiles, summarizedMessages, droppedBlocks }`.
`route` is `"two-stage" | "native" | "serialized"` (renamed from `strategy` when stages arrived; core reads only
the two file-list keys, which **must keep pi's names** or cumulative file tracking breaks silently).
`tokensBefore` passes through from `preparation` (it sizes the whole live context, so a moved cut does not
invalidate it), while `firstKeptEntryId` is **ours to move** — core honors whatever the result returns
(`agent-session.js:1412-1418`), and `cut.ts` only ever moves it earlier, which keeps that tail at least as long as
core intended. So core's default ~20k-token native tail is a floor here, not a fixed choice.

## Serializer

`serialize.ts` keeps pi's labels (`[User]:`, `[Assistant thinking]:`, `[Assistant]:`,
`[Assistant tool calls]:`, `[Tool result]:`, plus `[Bash]`, `[Bash result]`, `[System note]`,
`[Compaction summary]`) and changes the policy: thinking off by default (it is normally the largest block in a session,
and pi keeps it in the live context anyway, so dropping it from the transcript loses nothing — `hideThinkingBlock` is
display-only), per-tool result caps that know an
`agent` report is worth more than `read` output, argument renderings that understand pi-coder's tools (`agent`
keeps action/agent/runId/title and reports `taskChars`; unknown tools degrade to sorted argument **key names**
only), and newest-first packing under `serializedMaxTokens` so an overflow request cannot fail to fit. Look up
transcript-derived keys through `configured()` (`Object.hasOwn`), never bare indexing: a tool or argument named
`constructor` otherwise yields a function where a character budget belongs.

Anchoring cannot help stage 2 sizing and this is not an oversight: stage 2 sends a text blob we serialize ourselves,
so no historical usage describes it. `packWithinBudget` therefore still decides which transcript blocks survive on
a chars/4 estimate — the reason gap 7's budget should come from the window rather than from a number this crude
(see `failures.md`).

## Stage 1's span window (`stageOneSpanEntries`)

`buildSessionProjection` already does what the old hand-built window and seeding did: hoists the newest compaction
to index 0, drops rows older than the previous fold's `firstKeptEntryId`, applies `context_edit` omissions and
replacements, and in pi 1.1 emits a summary message only for the index-0 compaction, so an older retained fold row
contributes no message. `stageOneSpanEntries(projection, firstKeptEntryId)` finds the boundary in
`projection.entries` by `sourceEntry.id` and slices before it; a missing id returns every projected entry with
`cutFound: false`. There is no in-memory rebuild any more, so the old double-hoist and missing-checkpoint defects
cannot recur.

`keptEntry` still comes from `buildContextEntries()` (falling back to `getBranch()` when the boundary is not
context-visible), because only that answers whether the boundary's count survives into the cached prefix.
`spanEntries` for counting is `sizingEntries(span.entries)`, and the ledger uses
`fileOrderSizingEntries(projection.entries, branch)` to restore branch position before `headAt`; projected rows
map to clean `message` entries carrying their resolved messages, dropping rows with no messages (labels, plain
custom entries, omitted targets).

`test/modules/compaction/session-fixture.test.ts` pins the projection on real files. `hosted-three-folds.jsonl`
carries the newest checkpoint at index 0 and the older retained compaction row with no message; a raw branch prefix
is longer than the projected span, proving the projection's window is load-bearing. `hosted-cut-before-checkpoint`
cuts inside the retained tail, and pi's hoisted checkpoint still leads the body. Order and membership are both
invariants, so the assertions compare message identity at each position, not just summary count.

Stage 1 no longer re-appends entries into an in-memory session, so the old `custom_message` `Date.now()` timestamp
re-stamp is gone. Fixture comparisons still project to `{ role, content }` because provider adapters drop
`timestamp` anyway, not because the projection mints a new one.

## Request parity

The cache entry stage 1 wants was created by pi's **turn** requests, so anything our rebuilt body adds, drops, or
re-values sits in prefix territory.

**`tool_choice` is not sent** (dropped 2026-09-06). Stage 1 used to send `toolChoice: "none"` while keeping the
parent's tool definitions, on the theory that the field is the portable way to forbid calls and the instruction text
is the backstop. Removed because it was the **only** body key our request carried that pi's own requests do not, and
because on a server that recognizes in-band calls by applying a grammar rather than honoring a parameter, asking for
no tool calls plausibly switches that parser off — and then the call comes back as **text**. The second is inference
from one run, not a proven mechanism: `01a07567` (2026-09-06 06:30, llama.cpp `qwen3.8-27b`) accepted stage 1 at
`stopReason: stop` with a summary whose last line was a bare `</tool_call>` — the model's own tool invocation, in
the summary that got accepted and handed to stage 2. Earlier evidence cuts the other way on cost: an un-truncated
design that *did* send `tool_choice` reached `input: 376, cacheRead: 34339`, so the field did not disturb the cache
then. Residual gap: a call arriving as text is undetected, and that is the one case worth adding a tail-shape
detector for. Verify on the next stage-1 run that `prefix.parameters` is empty, and that if the model still calls,
the rejection reads `attempt.outcome: rejected` with `stopReason: toolUse` rather than a `stop` carrying prose.

**Both stages forward the thinking level.** Omitting it was not neutral: on the compatible branches pi-ai renders
`enable_thinking = !!options.reasoningEffort` before mapping the level through `model.thinkingLevelMap`, so a
request that never asks gets `enable_thinking: false` and no effort key while pi's has `true` plus the user's level
— a difference inside the templated preamble, where it costs the whole cache read. `turnThinkingEffort` in
`summarize.ts` sends the level under the same two conditions pi's turn request would (model supports reasoning,
level not off), and the caller reads it from `pi.getThinkingLevel()` inside a `try/catch`. That guard is for **the
build**, not for children: every bound session answers the getter from its own state, so a delegated child has its
own level and stage 1 is matched against that child's turns, which is what parity means there. The catch covers a
method absent on an older running pi and a handler surface that refuses the call; a presence check would cover only
the first. Two easy-to-miss details: we call `modelRegistry.complete()`, which takes **API-level** options, so the
field is `reasoningEffort` holding a *level* — the `reasoning` → `reasoningEffort` translation lives in
`streamSimple`, which we do not use (same reason `toolChoice` reached the wire as `tool_choice` for us); and passing
`"off"` through is not the same as dropping it, because `!!"off"` is truthy and would flip `enable_thinking` to
`true`, hence the collapse to `undefined`.

Stage 2 forwards it too, reversing an earlier ruling that it should not. "Leave it unset" does not mean "send no
parameter": the qwen, deepseek and zai branches render an absent level as an **explicit disable**
(`enable_thinking: false`, `thinking: {type: "disabled"}`), so the reduce was the one request in the pipeline that
turned thinking off while pi's turns and core's own summarizer (`compaction.js:463-468`) forwarded the level. The
old argument — thinking tokens compete with the summary's output budget — is answered by the 65,536 ceiling in
`sizing.md`: thinking can no longer starve the reply, and a summary is a reasoning task. The stage-2 call now
passes `thinkingLevel: sessionThinkingLevel(input.pi)` and goes through the same `turnThinkingEffort` guard.

**The model's own sampling parameters are merged.** pi's turn request goes through `streamSimple` →
`buildBaseOptions`, which sets `samplingParams: {...model.samplingParams, ...options.samplingParams}`, and
`buildParams` finishes with `Object.assign(params, options.samplingParams)` — **last, so these keys override the
named fields**. Our `modelRegistry.complete()` path never runs `buildBaseOptions`, so anything a user configured on
the model (`top_p`, `top_k`, `min_p`, `repetition_penalty`, `chat_template_kwargs`) reached pi's body and not ours.
On llama.cpp, vLLM and SGLang that is prefix territory, because those land in the chat template; the type doc is
explicit that only the OpenAI-compatible adapters read it, so elsewhere the merge is inert rather than a second
behavior. `callForSummary` now does the merge, which puts it on **both** rungs: stage 1 for parity, stage 2 because
a configured `repetition_penalty` exists to fix that model's output habits and the summarizer is the same model.
Consequences, so nobody calls them bugs: a configured `max_completion_tokens` overrides our stage budget here
exactly as it overrides pi's turn budget there (parity, not a leak — the cap is a default, not a guarantee); and the
omission is detectable rather than silent, because the adapter assigns these as keys and a missing merge shows up as
`-top_p` in `prefix.parameters`. No live record has ever shown one, which is the evidence that neither local route
configures sampling parameters today — the fix closes a latent break for other people's configs, not an active one
for ours.
