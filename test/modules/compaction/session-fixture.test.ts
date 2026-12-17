import {
    buildSessionContext,
    buildSessionProjection,
    convertToLlm,
    SessionManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { messageLadder } from "../../../src/modules/compaction/chain";
import {
    cutMessages,
    previousFoldWindowStart,
    stageOneSpanEntries,
} from "../../../src/modules/compaction/span-session";
import type {
    CompactionAttemptFields,
    CompactionTraceRecord,
} from "../../../src/modules/compaction/trace";
import { fixturePath, openTraceLog, sessionIdOf } from "../../helpers/compaction-trace";

/**
 * A real llama.cpp session.
 *
 * It exists because every other compaction test builds its branch out of `compaction-doubles.ts`, which is our
 * model of what pi writes. A hand-built branch cannot disagree with a hand-built branch, so this file is the
 * only thing here that can notice pi's real on-disk shape moving.
 *
 * Captured 2026-09-06 from a fresh session on the local llama.cpp server. Provider names are normalized to
 * `llamacpp` in both fixtures, as they were in the pair these replaced: the alias a given machine's provider
 * config happens to use is not a fact about pi's on-disk shape, and pinning it would tie a golden value to one
 * person's config file. Everything else is raw - real entry ids, real timestamps, real message text.
 */
const FIXTURE = fixturePath("session", "llamacpp-post-compaction.jsonl");

/** The trace fixture is the same run's verdict, so the two artifacts must agree with each other. */
const TRACE_FIXTURE = fixturePath("compaction-trace.healthy.jsonl");

/** Ids as pi wrote them: short entry ids, the compaction that ran, and the retained-tail boundary it chose. */
const FIRST_KEPT = "3162e48e";

/**
 * Strip the fields a provider never sees, keeping only the wire identity of each message.
 *
 * Both sides of every comparison now come from pi's own projection, so this is about asking the prefix question
 * over `{role, content}` rather than over timestamps or bookkeeping fields an adapter would drop anyway.
 */
function requestShaped(messages: unknown[]): { role: string; content: unknown }[] {
    return (messages as { role?: string; content?: unknown }[]).map((message) => ({
        role: message.role ?? "?",
        content: message.content,
    }));
}

function replay() {
    const manager = SessionManager.open(FIXTURE);
    // Stage 1 saw the branch before this fold was appended. The fixture is the post-compaction file, so cut the
    // recorded fold row off before projecting: the projection is then the parent request's resolved view, and
    // stage 1 slices it at the boundary the fold chose.
    const branch = manager.getBranch();
    const foldIndex = branch.findIndex((entry) => entry.type === "compaction");
    const beforeFold = foldIndex < 0 ? branch : branch.slice(0, foldIndex);
    const span = stageOneSpanEntries(buildSessionProjection(beforeFold), FIRST_KEPT);
    const messages = convertToLlm(cutMessages(span));
    const ladder = messageLadder(requestShaped(messages));

    return {
        span,
        messages,
        copiedEntries: span.entries.length,
        skippedEntries: 0,
        head: ladder.get(ladder.size) ?? "",
    };
}

/**
 * One stage's attempt record, read through the log its recorder wrote and scoped to the session this fixture
 * replays. Throws rather than returning `undefined`: a missing record means the pair no longer describes one run,
 * which is a fixture defect, and a silent `undefined` would let the caller assert nothing at all.
 */
function traceAttempt(strategy: string): CompactionAttemptFields {
    const session = sessionIdOf(FIXTURE);
    const record = openTraceLog(TRACE_FIXTURE)
        .read({ where: (row) => row.session === session })
        .find(
            (row): row is CompactionTraceRecord =>
                row.stage === "attempt" && row.strategy === strategy,
        );
    const attempt = record?.attempt;
    if (attempt === undefined) {
        throw new Error(
            `no ${strategy} attempt record in the trace fixture for session ${session}`,
        );
    }

    return attempt;
}

/**
 * The third fold of a real hosted session - the case that broke stage 1's prefix cache.
 *
 * Two folds sit inside this span. pi 1.1 emits only the newest fold's summary - an earlier retained compaction
 * contributes no message. Taking pi's projection directly hoists the newest checkpoint once and applies the fold
 * window, which is what keeps the body a prefix instead of re-reading text no provider ever cached.
 */
const HOSTED = fixturePath("session", "hosted-three-folds.jsonl");
/** Fold three's retained-tail boundary, fold two's own entry, and fold two's boundary. */
const HOSTED_CUT = "934f4af4";
const HOSTED_NEWER_SUMMARY = "bfbcc08f";
const HOSTED_WINDOW_START = "883585c1";

function wireKey(messages: unknown[]): string[] {
    return requestShaped(messages).map((message) => JSON.stringify(message));
}

function summaryIndices(messages: unknown[]): number[] {
    return (messages as { content?: unknown }[]).flatMap((message, index) =>
        JSON.stringify(message.content).includes("compacted into the following summary")
            ? [index]
            : [],
    );
}

/**
 * Whether stage 1's messages appear in pi's live body in the same order.
 *
 * Order is the whole defect, and an index comparison would blame a benign difference: a `model_change` entry
 * carries no message, so the two lists are not the same length. A cursor answers the question that matters -
 * is this body drawn from that one, without shuffling.
 */
function orderAlignment(ours: unknown[], live: unknown[]): { ok: boolean; detail: string } {
    const ourKeys = wireKey(ours);
    const liveKeys = wireKey(live);
    let cursor = 0;
    for (const [index, key] of ourKeys.entries()) {
        const found = liveKeys.slice(cursor).indexOf(key);
        if (found < 0) {
            return {
                ok: false,
                detail: `ours[${String(index)}] not found at or after live[${String(cursor)}]`,
            };
        }
        cursor += found + 1;
    }

    return { ok: true, detail: `${String(ourKeys.length)} messages in live order` };
}

/** The entry fold three *wrote*, which did not exist while its stage-1 request was in flight. */
const HOSTED_RESULT = "d2c7b72e";

function foldThreeReplay() {
    const manager = SessionManager.open(HOSTED);
    const branch = manager.getBranch();
    const cutIndex = branch.findIndex((entry) => entry.id === HOSTED_CUT);
    // The branch as it stood when stage 1 ran: the retained-tail boundary is present (the slice needs to find it),
    // and the compaction this fold produced is not.
    const atRequest = branch.slice(
        0,
        branch.findIndex((entry) => entry.id === HOSTED_RESULT),
    );
    const leafId = String(atRequest[atRequest.length - 1].id);

    // pi's own live body at that leaf: the same entries, resolved once.
    const live = convertToLlm(buildSessionContext(atRequest, leafId).messages);

    // The same pair production uses: pi's projection, sliced at the boundary fold three chose.
    const projection = buildSessionProjection(atRequest, leafId);
    const span = stageOneSpanEntries(projection, HOSTED_CUT);
    const windowStart = previousFoldWindowStart(atRequest);
    const ours = convertToLlm(cutMessages(span));
    const unwindowed = atRequest.slice(0, cutIndex);

    return {
        atRequest,
        branch,
        cutIndex,
        live,
        ours,
        span,
        unwindowed,
        windowStart,
    };
}

describe("hosted three-fold fixture", () => {
    it("pairs the window with core's boundaryStart: the previous fold's first kept entry", () => {
        const { cutIndex, span, windowStart } = foldThreeReplay();

        expect(cutIndex).toBeGreaterThan(0);
        expect(windowStart).toBe(HOSTED_WINDOW_START);
        expect(span.cutFound).toBe(true);
    });

    it("keeps every summary pi's live body carries, and none it dropped", () => {
        const { live, ours } = foldThreeReplay();

        // pi 1.1 emits only the newest fold's summary; an older retained compaction contributes no message.
        expect(summaryIndices(live)).toHaveLength(1);
        expect(summaryIndices(ours)).toEqual(summaryIndices(live));
    });

    it("sends stage 1's body in the order the provider already read it", () => {
        const { live, ours } = foldThreeReplay();
        const alignment = orderAlignment(ours, live);

        expect(alignment.detail).toContain("in live order");
        expect(alignment.ok).toBe(true);

        // pi 1.1 emits a single summary - the newest fold's - so the shuffle shows up as identity, not as a
        // second index: our rebuild must carry live's summary, and the older fold's must not win.
        expect(summaryIndices(ours)).toEqual(summaryIndices(live));
        expect(wireKey(ours)[0]).toBe(wireKey(live)[0]);
    });

    it("sends a prefix in live order, with the window still load-bearing", () => {
        const { live, ours, span, unwindowed } = foldThreeReplay();

        expect(orderAlignment(ours, live).ok).toBe(true);
        expect(wireKey(ours)[0]).toBe(wireKey(live)[0]);
        // The projection's window is what keeps this a prefix: the raw branch prefix reaches past the last fold
        // into text no provider ever cached.
        expect(unwindowed.length).toBeGreaterThan(span.entries.length);
    });

    it("hoists the newest checkpoint and keeps the older fold row without a second summary", () => {
        const { branch, span } = foldThreeReplay();
        const compactions = span.entries
            .filter((entry) => entry.sourceEntry.type === "compaction")
            .map((entry) => ({ id: entry.sourceEntry.id, messages: entry.messages.length }));

        // pi's projection hoists the newest checkpoint to index 0 and leaves the older compaction as a row whose
        // messages are empty; the live body carries only the newest summary.
        expect(compactions).toEqual([
            { id: HOSTED_NEWER_SUMMARY, messages: 1 },
            { id: "15efdff2", messages: 0 },
        ]);
        expect(branch.length).toBeGreaterThan(0);
        expect(span.cutFound).toBe(true);
    });
});

/**
 * A real session whose second fold cuts inside the retained tail - the shape the three-fold fixture cannot reach.
 *
 * Captured 2026-09-06 from the run that logged `at messages[2] ours=assistant/1082c/7b163faf
 * pi=user/11910c/99b51f75`. Both folds' `firstKeptEntryId` rows are assistants inside the previous fold's retained
 * tail, so in the raw branch the newest checkpoint row sits AFTER this fold's cut and an old file-order window
 * missed it. pi's projection hoists it to index 0, so stage 1 begins with the checkpoint the provider already
 * cached. Untrimmed and unedited: real ids, real provider counts.
 */
const CUT_BEFORE = fixturePath("session", "hosted-cut-before-checkpoint.jsonl");
/** The second fold's own row, which did not exist while its stage-1 request was in flight. */
const CUT_BEFORE_RESULT = "8d61f3d7";
const CUT_BEFORE_CUT = "406f434b";

function cutBeforeCheckpointReplay() {
    const manager = SessionManager.open(CUT_BEFORE);
    const branch = manager.getBranch();
    const atRequest = branch.slice(
        0,
        branch.findIndex((entry) => entry.id === CUT_BEFORE_RESULT),
    );
    const leafId = String(atRequest[atRequest.length - 1].id);
    const live = convertToLlm(buildSessionContext(atRequest, leafId).messages);

    const windowStart = previousFoldWindowStart(atRequest);
    const projection = buildSessionProjection(atRequest, leafId);
    const span = stageOneSpanEntries(projection, CUT_BEFORE_CUT);
    const ours = convertToLlm(cutMessages(span));
    const missing = convertToLlm(
        cutMessages({
            entries: span.entries.filter((entry) => entry.sourceEntry.type !== "compaction"),
            cutFound: span.cutFound,
        }),
    );

    return { atRequest, live, missing, ours, projection, span, windowStart };
}

describe("hosted cut-before-checkpoint fixture", () => {
    it("hoists the newest checkpoint ahead of a boundary that sits before its retained tail", () => {
        const { projection, span } = cutBeforeCheckpointReplay();

        expect(span.cutFound).toBe(true);
        expect(span.entries[0]?.sourceEntry.type).toBe("compaction");
        expect(span.entries[0]?.messages).toHaveLength(1);
        expect(projection.entries[span.entries.length]?.sourceEntry.id).toBe(CUT_BEFORE_CUT);
    });

    it("sends the checkpoint pi already has at its front", () => {
        const { live, ours } = cutBeforeCheckpointReplay();

        expect(summaryIndices(ours)[0]).toBe(0);
        expect(wireKey(ours)[0]).toBe(wireKey(live)[0]);
        expect(orderAlignment(ours, live).ok).toBe(true);
    });

    it("is the difference the hoisted checkpoint makes, measured against the same live body", () => {
        const { live, missing, ours } = cutBeforeCheckpointReplay();

        // The body without the checkpoint is not shuffled, it is short: it drops the leading checkpoint and keeps
        // everything after it in pi's order. So an order-only comparison says nothing here - identity at position
        // 0, and the message count, are what separate this from the ordering bug the three-fold fixture pins.
        expect(summaryIndices(missing)).toEqual([]);
        expect(summaryIndices(live)[0]).toBe(0);
        expect(wireKey(missing)[0]).not.toBe(wireKey(live)[0]);
        expect(ours.length).toBe(missing.length + 1);
        expect(wireKey(ours).slice(1)).toEqual(wireKey(missing));
        expect(orderAlignment(missing, live).ok).toBe(true);
    });
});

describe("recorded session fixture", () => {
    it("opens through pi's own loader and keeps its shape", () => {
        const manager = SessionManager.open(FIXTURE);
        const branch = manager.getBranch();

        expect(branch).toHaveLength(51);
        const compactions = branch.filter((entry) => entry.type === "compaction");
        expect(compactions).toHaveLength(1);
        expect(branch.some((entry) => entry.id === FIRST_KEPT)).toBe(true);

        // The mix pi actually wrote, which no hand-built branch in this suite covers. Pinned exactly rather than
        // as thresholds: this fixture is a snapshot of a real session, and a number moving means the shape moved.
        const kinds = new Map(branch.map((entry) => [entry.type, 0]));
        for (const entry of branch) {
            kinds.set(entry.type, (kinds.get(entry.type) ?? 0) + 1);
        }
        expect(kinds.get("message")).toBe(30);
        expect(kinds.get("custom")).toBe(17);
        expect(kinds.has("custom_message")).toBe(true);
        expect(kinds.has("model_change")).toBe(true);
        expect(kinds.has("thinking_level_change")).toBe(true);
    });

    it("rebuilds the exact span the live run sent", () => {
        const replayed = replay();

        expect(replayed.span.cutFound).toBe(true);
        expect(replayed.span.entries).toHaveLength(28);
        expect(replayed.copiedEntries).toBe(28);
        // The projection loads every entry type, so no source row is silently unrepresentable.
        expect(replayed.skippedEntries).toBe(0);
        expect(replayed.messages).toHaveLength(17);
        expect(replayed.messages.map((message) => message.role)).toEqual([
            "user",
            "user",
            "assistant",
            "toolResult",
            "toolResult",
            "assistant",
            "toolResult",
            "toolResult",
            "assistant",
            "toolResult",
            "assistant",
            "user",
            "assistant",
            "toolResult",
            "assistant",
            "toolResult",
            "toolResult",
        ]);

        // Tripwire for the projection and cut themselves: any change to span slicing or message conversion
        // moves this head, and the input is a real session rather than a model of one.
        expect(replayed.head).toBe("2d54d1ca019d4841");
    });

    it("agrees with the trace fixture from the same run", () => {
        const native = traceAttempt("native");
        const replayed = replay();

        expect(native.messageCount).toBe(replayed.messages.length);
        expect(native.copiedEntries).toBe(replayed.copiedEntries);
        expect(native.provider).toBe("llamacpp");
    });
});
