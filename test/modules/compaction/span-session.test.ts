import {
    SessionManager,
    buildSessionProjection,
    type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { ContextMessage } from "../../../src/modules/compaction/types";
import { describe, expect, it } from "vitest";

import {
    cutMessages,
    previousFoldWindowStart,
    sizingEntries,
    stageOneSpanEntries,
} from "../../../src/modules/compaction/span-session";
import { assistantMessage, toolResultMessage, userMessage } from "../../helpers/compaction-doubles";

/**
 * A branch built through pi's own appends, so every id referenced below is an id pi actually minted.
 */
/** pi refuses message-shaped summaries through `appendMessage`, so the fixtures narrow them out. */
function append(manager: SessionManager, message: ContextMessage): string {
    if (message.role === "compactionSummary" || message.role === "branchSummary") {
        throw new TypeError(`pi stores ${message.role} entries through their own append`);
    }
    return manager.appendMessage(message);
}

function buildBranch() {
    const manager = SessionManager.inMemory("/tmp");
    const first = append(manager, userMessage("first request"));
    const withCall = append(
        manager,
        assistantMessage({ text: "answer", calls: [{ id: "c1", name: "read" }] }),
    );
    const result = append(
        manager,
        toolResultMessage({ callId: "c1", tool: "read", text: "file contents here" }),
    );
    const compaction = manager.appendCompaction(
        "## Goal\n\nearlier checkpoint\n\n## Progress\n\n- [x] earlier checkpoint",
        first,
        1000,
    );
    const second = append(manager, userMessage("second request"));
    const mailbox = manager.appendCustomMessageEntry(
        "pi-coder:agent-mailbox",
        "run finished quietly",
        false,
    );
    const tail = append(manager, userMessage("the retained tail starts here"));
    const tailReply = append(manager, assistantMessage({ text: "and continues" }));
    return { manager, first, withCall, result, compaction, second, mailbox, tail, tailReply };
}

function rendered(messages: readonly unknown[]): string {
    return JSON.stringify(messages);
}

describe("stage-1 span projection", () => {
    it("truncates exactly where compaction will keep from", () => {
        const branch = buildBranch();
        const projection = branch.manager.buildSessionProjection();
        const cut = stageOneSpanEntries(projection, branch.tail);
        const tailIndex = projection.entries.findIndex(
            (entry) => entry.sourceEntry.id === branch.tail,
        );

        expect(cut.cutFound).toBe(true);
        expect(cut.entries.map((entry) => entry.sourceEntry.id)).toEqual(
            projection.entries.slice(0, tailIndex).map((entry) => entry.sourceEntry.id),
        );
        expect(cut.entries.some((entry) => entry.sourceEntry.id === branch.tail)).toBe(false);
        expect(cut.entries[0]?.sourceEntry.id).toBe(branch.compaction);
    });

    it("returns everything when the kept id is not on this path, and says so", () => {
        const branch = buildBranch();
        const projection = branch.manager.buildSessionProjection();
        const uncut = stageOneSpanEntries(projection, "not-an-entry");

        // The length cannot tell an uncut span from a merely long one, which is why the flag exists at all: a
        // caller that only looked at `entries` would send the retained tail again and read it back as normal.
        expect(uncut.cutFound).toBe(false);
        expect(uncut.entries).toEqual(projection.entries);
    });

    it("carries pi's resolved context minus the retained tail, previous checkpoint included", () => {
        const branch = buildBranch();
        const projection = branch.manager.buildSessionProjection();
        const cut = stageOneSpanEntries(projection, branch.tail);

        const text = rendered(cutMessages(cut));
        expect(text).toContain("first request");
        expect(text).toContain("file contents here");
        expect(text).toContain("earlier checkpoint");
        expect(text).toContain("second request");
        expect(text).toContain("run finished quietly");
        expect(text).not.toContain("the retained tail starts here");
        expect(text).not.toContain("and continues");
        expect(cut.entries).toHaveLength(
            projection.entries.findIndex((entry) => entry.sourceEntry.id === branch.tail),
        );
    });

    it("keeps the tool call and its result as real messages, not as text", () => {
        const branch = buildBranch();
        const cut = stageOneSpanEntries(branch.manager.buildSessionProjection(), branch.tail);
        const messages = cutMessages(cut);

        const withCall = messages.find(
            (message) =>
                message.role === "assistant" &&
                message.content.some((block) => block.type === "toolCall"),
        );
        const result = messages.find((message) => message.role === "toolResult");
        expect(withCall).toBeDefined();
        expect(result?.role === "toolResult" && result.toolName).toBe("read");
    });

    it("projects branch summaries and drops labels from the counted body", () => {
        const branch = buildBranch();
        const entries: SessionEntry[] = [
            ...branch.manager.getBranch(),
            {
                type: "branch_summary",
                id: "bs-1",
                parentId: branch.tailReply,
                timestamp: "1970-01-01T00:00:00.000Z",
                summary: "a branch that was left behind",
                fromId: branch.first,
            },
            {
                type: "label",
                id: "lb-1",
                parentId: "bs-1",
                timestamp: "1970-01-01T00:00:00.000Z",
                targetId: branch.first,
                label: "checkpoint",
            },
        ];
        const projection = buildSessionProjection(entries, "lb-1");
        const cut = stageOneSpanEntries(projection, "lb-1");

        expect(cut.cutFound).toBe(true);
        expect(cut.entries.some((entry) => entry.sourceEntry.id === "bs-1")).toBe(true);
        const text = rendered(cutMessages(cut));
        expect(text).toContain("a branch that was left behind");
        expect(text).toContain("first request");
        const sized = sizingEntries(cut.entries);
        expect(sized.some((entry) => entry.type === "branch_summary")).toBe(true);
        expect(sized.some((entry) => entry.type === "label")).toBe(false);
    });

    it("keeps plain custom entries as sources but charges nothing for them", () => {
        const manager = SessionManager.inMemory("/tmp");
        append(manager, userMessage("visible"));
        const marker = manager.appendCustomEntry("pi-coder:scratchpad", { path: "/tmp/x" });
        const tail = append(manager, userMessage("the tail starts here"));
        const cut = stageOneSpanEntries(manager.buildSessionProjection(), tail);

        expect(cut.entries.some((entry) => entry.sourceEntry.id === marker)).toBe(true);
        expect(sizingEntries(cut.entries).some((entry) => entry.id === marker)).toBe(false);
        const text = rendered(cutMessages(cut));
        expect(text).toContain("visible");
        expect(text).not.toContain("/tmp/x");
    });

    it("lets the projection drop an entry a null context edit removed", () => {
        const manager = SessionManager.inMemory("/tmp");
        append(manager, userMessage("first request"));
        const trigger = manager.appendCustomMessageEntry(
            "pi-coder:continue",
            "<pi_coder_notice>MARKER</pi_coder_notice>",
            false,
        );
        manager.appendContextEdit(trigger, null);
        const tail = append(manager, userMessage("the retained tail starts here"));

        const span = stageOneSpanEntries(manager.buildSessionProjection(), tail);
        const text = rendered(cutMessages(span));

        expect(span.entries.some((entry) => entry.sourceEntry.id === trigger)).toBe(true);
        expect(sizingEntries(span.entries).some((entry) => entry.id === trigger)).toBe(false);
        expect(text).not.toContain("MARKER");
        expect(text).toContain("first request");
        expect(
            manager
                .buildSessionProjection()
                .messages.some(
                    (message) =>
                        message.role === "custom" && message.customType === "pi-coder:continue",
                ),
        ).toBe(false);
    });

    it("applies a context edit that sits after the cut", () => {
        const manager = SessionManager.inMemory("/tmp");
        append(manager, userMessage("first request"));
        const trigger = manager.appendCustomMessageEntry(
            "pi-coder:continue",
            "<pi_coder_notice>MARKER</pi_coder_notice>",
            false,
        );
        const tail = append(manager, userMessage("the retained tail starts here"));
        // The omission lands at turn_end, after the response and after the cut the fold chose.
        const edit = manager.appendContextEdit(trigger, null);

        const span = stageOneSpanEntries(manager.buildSessionProjection(), tail);

        // The projection applies the edit before the span is sliced, so the trigger stays as a source row with no
        // messages and the edit row itself never enters the span.
        expect(span.entries.some((entry) => entry.sourceEntry.id === trigger)).toBe(true);
        expect(span.entries.find((entry) => entry.sourceEntry.id === trigger)?.messages).toEqual(
            [],
        );
        expect(span.entries.some((entry) => entry.sourceEntry.id === tail)).toBe(false);
        expect(span.entries.some((entry) => entry.sourceEntry.id === edit)).toBe(false);
        expect(rendered(cutMessages(span))).not.toContain("MARKER");
    });

    it("sizes the resolved message a context edit produced, not the original source row", () => {
        const manager = SessionManager.inMemory("/tmp");
        append(manager, userMessage("first request"));
        const trigger = manager.appendCustomMessageEntry(
            "pi-coder:continue",
            "<pi_coder_notice>ORIGINAL</pi_coder_notice>",
            false,
        );
        manager.appendContextEdit(trigger, {
            content: "<pi_coder_notice>REPLACED</pi_coder_notice>",
        });
        const tail = append(manager, userMessage("the tail starts here"));
        const span = stageOneSpanEntries(manager.buildSessionProjection(), tail);

        const sized = JSON.stringify(
            sizingEntries(span.entries).filter((entry) => entry.id === trigger),
        );
        expect(sized).toContain("REPLACED");
        expect(sized).not.toContain("ORIGINAL");
    });

    it("keeps a compaction entry that is first on the path", () => {
        const manager = SessionManager.inMemory("/tmp");
        manager.appendCompaction(
            "## Goal\n\nsolo checkpoint\n\n## Progress\n\n- [x] solo checkpoint",
            "nonexistent-entry-id",
            10,
        );
        const after = append(manager, userMessage("after the checkpoint"));
        const projection = manager.buildSessionProjection();

        expect(projection.entries[0]?.sourceEntry.type).toBe("compaction");
        const uncut = stageOneSpanEntries(projection, "no-such-entry");
        expect(uncut.cutFound).toBe(false);
        const text = rendered(cutMessages(uncut));
        expect(text).toContain("solo checkpoint");
        expect(text).toContain("after the checkpoint");

        const cut = stageOneSpanEntries(projection, after);
        expect(cut.cutFound).toBe(true);
        expect(cut.entries[0]?.sourceEntry.type).toBe("compaction");
        expect(rendered(cutMessages(cut))).toContain("solo checkpoint");
    });
});

describe("stage-1 window", () => {
    it("has no window start before the first fold, and no cut without a named entry", () => {
        const manager = SessionManager.inMemory("/tmp");
        append(manager, userMessage("nothing compacted yet"));
        const entries = manager.getBranch();
        const projection = manager.buildSessionProjection();

        expect(previousFoldWindowStart(entries)).toBeUndefined();
        expect(stageOneSpanEntries(projection, "no-such-entry").cutFound).toBe(false);
    });

    it("keeps a first fold's whole resolved span, since its window starts at the first entry", () => {
        const branch = buildBranch();
        const entries = branch.manager.getBranch();
        const projection = branch.manager.buildSessionProjection();

        // The only compaction here keeps the very first entry, so the projection drops nothing from that window:
        // folds at or beyond two are where the resolved view and the raw branch part company, which
        // `session-fixture.test.ts` measures on a recorded session.
        expect(previousFoldWindowStart(entries)).toBe(branch.first);
        expect(projection.entries[0]?.sourceEntry.id).toBe(branch.compaction);
        expect(projection.entries.some((entry) => entry.sourceEntry.id === branch.first)).toBe(
            true,
        );
        const cut = stageOneSpanEntries(projection, branch.tail);
        const tailIndex = projection.entries.findIndex(
            (entry) => entry.sourceEntry.id === branch.tail,
        );
        expect(cut.cutFound).toBe(true);
        expect(cut.entries).toHaveLength(tailIndex);
    });
});
