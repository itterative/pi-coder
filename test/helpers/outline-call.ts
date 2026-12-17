import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { ContainerState } from "../../src/modules/sandbox/container/state";
import { dispatchAction, failureText } from "../../src/tools/code/actions";
import { DEFAULT_CHAR_LIMIT, MIN_CHAR_LIMIT } from "../../src/tools/code/languages";
import type { SemanticSearch } from "../../src/tools/code/semantic/types";
import { createCodeSource, type CodeReadRoots } from "../../src/tools/code/source";
import { CallTiming } from "../../src/tools/code/timing";
import {
    type CodeAction,
    type CodeActionResult,
    type CodeDetail,
    type CodeToolParams,
    type KindFilter,
} from "../../src/tools/code/types";

/**
 * Run one engine action the way a request does.
 *
 * The tool registration is gone, so a test that used to reach for the model-facing tool now goes through
 * the same dispatch the socket server uses: same clamping, same failure text, same details. Tests that care
 * about the wire rather than the engine belong in `server.test.ts`, which drives the real command.
 */
export interface OutlineCallOptions {
    container?: ContainerState;
    readRoots?: CodeReadRoots;
    semantic?: SemanticSearch;
    timing?: CallTiming;
}

export async function callOutline(
    ctx: ExtensionContext,
    params: Record<string, unknown>,
    options: OutlineCallOptions = {},
): Promise<CodeActionResult> {
    const effective: CodeToolParams = {
        action: params.action as CodeAction,
        path: params.path as string | undefined,
        paths: params.paths as string[] | undefined,
        query: params.query as string | undefined,
        detail: params.detail as CodeDetail | undefined,
        kind: params.kind as KindFilter | undefined,
        within: params.within as string | undefined,
        limit: Math.max(MIN_CHAR_LIMIT, (params.limit as number | undefined) ?? DEFAULT_CHAR_LIMIT),
        offset: Math.max(0, Math.floor((params.offset as number | undefined) ?? 0)),
    };

    try {
        const source = await createCodeSource(ctx, options.container, options.readRoots);
        const result = await dispatchAction(
            source,
            effective,
            undefined,
            options.semantic,
            options.timing ?? new CallTiming(),
        );

        return result;
    } catch (error) {
        return {
            text: failureText(effective, error),
            details: {
                action: effective.action,
                path: effective.path ?? effective.paths?.join(", ") ?? ".",
                source: options.container?.active === true ? "container" : "local",
                files: 0,
            },
        };
    }
}
