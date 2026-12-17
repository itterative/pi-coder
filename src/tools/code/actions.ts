import { MissingPathError, paramPathInputs, parsePathTarget } from "./discovery";
import { runDeps } from "./deps";
import { runDigest } from "./digest";
import { runFlow } from "./flow";
import { runSearch } from "./search";
import { runShow } from "./show";
import type { CodeSource } from "./source";
import type { CallTiming } from "./timing";
import {
    isDeclarationKind,
    isUsageKind,
    type CodeAction,
    type CodeActionResult,
    type CodeToolParams,
    type KindFilter,
} from "./types";
import { runUsages } from "./usages";
import type { SemanticSearch } from "./semantic/types";

/**
 * The one place a request becomes an answer.
 *
 * Both front doors — the socket server the CLI talks to, and the `/outline` command's own admin actions —
 * come through here, so an action's routing, validation, and failure text exist once. Everything below
 * this layer is the engine: the actions themselves know only a `CodeSource`, their params, and a clock.
 */
export async function dispatchAction(
    source: CodeSource,
    params: CodeToolParams,
    signal: AbortSignal | undefined,
    semantic: SemanticSearch | undefined,
    timing: CallTiming,
): Promise<CodeActionResult> {
    const result = await runAction(source, params, signal, semantic, timing);

    // Taken here so the timings cover the action itself; assembling the details costs microseconds.
    return { text: result.text, details: { ...result.details, timing: timing.snapshot() } };
}

async function runAction(
    source: CodeSource,
    params: CodeToolParams,
    signal: AbortSignal | undefined,
    semantic: SemanticSearch | undefined,
    timing: CallTiming,
): Promise<CodeActionResult> {
    const base = {
        action: params.action,
        path: params.path ?? params.paths?.join(", ") ?? ".",
        source: source.kind,
    };

    if (params.within !== undefined && params.action !== "search" && params.action !== "usages") {
        return {
            text: `# within applies to search and usages, not ${params.action}`,
            details: { ...base, files: 0 },
        };
    }

    const kindProblem = kindMismatch(params.action, params.kind);

    if (kindProblem !== undefined) {
        return { text: kindProblem, details: { ...base, files: 0 } };
    }

    const detailProblem = detailMismatch(params.action, params.detail, params.kind);

    if (detailProblem !== undefined) {
        return { text: detailProblem, details: { ...base, files: 0 } };
    }

    switch (params.action) {
        case "digest": {
            const result = await runDigest(source, params, signal, timing);

            return {
                text: result.text,
                details: {
                    ...base,
                    files: result.files,
                    parseErrors: result.parseErrors,
                    truncated: result.truncated,
                },
            };
        }
        case "search": {
            const result = await runSearch(source, params, signal, semantic, timing);

            return {
                text: result.text,
                details: {
                    ...base,
                    files: result.files,
                    matches: result.matches,
                    parseErrors: result.parseErrors,
                    truncated: result.truncated,
                },
            };
        }
        case "show": {
            const result = await runShow(source, params, signal, timing);

            return {
                text: result.text,
                details: {
                    ...base,
                    files: result.files,
                    matches: result.matches,
                    parseErrors: result.parseErrors,
                    truncated: result.truncated,
                },
            };
        }
        case "usages": {
            const result = await runUsages(source, params, signal, timing);

            return {
                text: result.text,
                details: {
                    ...base,
                    files: result.files,
                    matches: result.matches,
                    parseErrors: result.parseErrors,
                    truncated: result.truncated,
                },
            };
        }
        case "deps": {
            const result = await runDeps(source, params, signal, timing);

            return {
                text: result.text,
                details: {
                    ...base,
                    files: result.files,
                    matches: result.matches,
                    parseErrors: result.parseErrors,
                    truncated: result.truncated,
                },
            };
        }
        case "flow": {
            const result = await runFlow(source, params, signal, timing);

            return {
                text: result.text,
                details: {
                    ...base,
                    files: result.files,
                    matches: result.matches,
                    parseErrors: result.parseErrors,
                    truncated: result.truncated,
                },
            };
        }
    }
}

/** A `kind` value must match the action's axis: the two value sets do not overlap. */
function kindMismatch(action: CodeAction, kind: KindFilter | undefined): string | undefined {
    if (kind === undefined) {
        return undefined;
    }

    if (action === "usages") {
        return isUsageKind(kind)
            ? undefined
            : `# kind=${kind} is a declaration kind; usages takes def, call, or ref`;
    }

    if (action === "digest" || action === "search") {
        return isDeclarationKind(kind)
            ? undefined
            : `# kind=${kind} is a usage kind; ${action} takes declaration kinds like function or heading`;
    }

    return `# kind applies to digest, search, and usages, not ${action}`;
}

/** `detail=files` is a file-level map, so it belongs to digest and takes no declaration kind filter. */
function detailMismatch(
    action: CodeAction,
    detail: CodeToolParams["detail"],
    kind: KindFilter | undefined,
): string | undefined {
    if (detail !== "files") {
        return undefined;
    }

    if (action !== "digest") {
        return `# detail=files applies to digest, not ${action}`;
    }

    if (kind !== undefined) {
        return "# detail=files maps files, not declarations; drop kind or use --detail=signatures";
    }

    return undefined;
}

/**
 * A failure the engine can explain, in its own words.
 *
 * `stat … ENOENT …` is a Node error, not an answer: an agent reads it as the engine being broken rather
 * than as a path it spelled wrong, and the same call with a directory that exists costs one line.
 * Everything else still reports the raw message, because an unexpected failure must not be dressed up as
 * a normal result.
 */
export function failureText(
    params: { action: string; path?: string; paths?: string[] },
    error: unknown,
): string {
    if (error instanceof MissingPathError) {
        return `# no such path: ${error.requested} · check the spelling, or outline digest <its parent>`;
    }

    const message = messageOf(error);
    const code = (error as { code?: unknown }).code;
    // A local `fs` error carries `code: "ENOENT"`. The container protocol sends only the message, with the code inside
    // it (`stat /x: ENOENT: no such file or directory, stat '/x'`), so both shapes have to be recognized — otherwise
    // the friendly answer appears on a host checkout and the raw one appears in every container session.
    const missing = code === "ENOENT" || message.includes("ENOENT");

    if (missing) {
        // The pattern's literal prefix is what actually failed to resolve, so name that rather than the pattern.
        const inputs = paramPathInputs(params);
        const requested = parsePathTarget(inputs?.[0]).base;

        return `# no such path: ${requested} · check the spelling, or outline digest <its parent>`;
    }

    return `# outline ${params.action} failed\n${message}`;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
