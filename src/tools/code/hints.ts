import type { CodeToolParams } from "./types";

/**
 * The shell spelling of a call, for the `# next:` and `# deeper:` hints the actions put in their own
 * output.
 *
 * The agent copies these lines, so they have to be runnable as written: the command name, the action as a
 * subcommand, the target as a positional argument, and the option flags after it. Values are quoted when
 * the shell would otherwise change them (`*`, spaces, quotes), because a hint that silently searches a
 * glob-expanded set of files is worse than no hint.
 */
export function outlineCommand(params: OutlineHintParams): string {
    const words = ["outline", params.action];
    const target = positionalTarget(params);

    if (target !== undefined) {
        words.push(quote(target));
    }

    for (const [flag, value] of optionFlags(params)) {
        words.push(flag, quote(value));
    }

    return words.join(" ");
}

/** The params a hint can render, narrowed to the fields the actions actually pass. */
export type OutlineHintParams = Pick<
    CodeToolParams,
    "action" | "path" | "query" | "detail" | "limit" | "offset" | "kind" | "within"
>;

/** Whether the action takes its query or selector list as the positional argument. */
function queryIsPositional(params: OutlineHintParams): boolean {
    return params.action === "search" || params.action === "show" || params.action === "usages";
}

/**
 * Where the target goes on the command line.
 *
 * `search`, `show`, and `usages` take a query or a selector list as their positional, so their `path` is an
 * option. `deps` and `flow` take the path itself. `digest` takes an optional path.
 */
function positionalTarget(params: OutlineHintParams): string | undefined {
    return queryIsPositional(params) ? params.query : params.path;
}

/** The options, in a fixed order so two hints for the same call are byte-identical. */
function optionFlags(params: OutlineHintParams): Array<[string, string]> {
    const flags: Array<[string, string]> = [];
    const positionalIsQuery = queryIsPositional(params);

    if (!positionalIsQuery && params.action === "flow" && params.query !== undefined) {
        flags.push(["--query", params.query]);
    }

    if (positionalIsQuery && params.path !== undefined) {
        flags.push(["--path", params.path]);
    }

    if (params.detail !== undefined) {
        flags.push(["--detail", params.detail]);
    }

    if (params.kind !== undefined) {
        flags.push(["--kind", params.kind]);
    }

    if (params.within !== undefined) {
        flags.push(["--within", params.within]);
    }

    if (params.offset !== undefined && params.offset > 0) {
        flags.push(["--offset", String(params.offset)]);
    }

    if (params.limit !== undefined) {
        flags.push(["--limit", String(params.limit)]);
    }

    return flags;
}

/** Single-quote anything the shell would interpret, so a copied hint means what the hint said. */
export function quote(value: string): string {
    if (value.length > 0 && /^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) {
        return value;
    }

    return `'${value.replaceAll("'", `'\\''`)}'`;
}
