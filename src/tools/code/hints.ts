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

    for (const target of positionalTargets(params)) {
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
    "action" | "path" | "paths" | "query" | "detail" | "limit" | "offset" | "kind" | "within"
>;

/** Every target the call names, in the order it named them. */
function pathTargets(params: OutlineHintParams): string[] {
    if (params.paths !== undefined && params.paths.length > 0) {
        return params.paths;
    }

    return params.path === undefined ? [] : [params.path];
}

/** Whether the action takes its query or selector list as the positional argument. */
function queryIsPositional(params: OutlineHintParams): boolean {
    return params.action === "search" || params.action === "show" || params.action === "usages";
}

/**
 * Where the target goes on the command line.
 *
 * `search`, `show`, and `usages` take a query or a selector list as their positional, so their paths are
 * options. `deps`, `flow`, and `digest` take their paths as positionals.
 */
function positionalTargets(params: OutlineHintParams): string[] {
    if (queryIsPositional(params)) {
        return params.query === undefined ? [] : [params.query];
    }

    return pathTargets(params);
}

/** The options, in a fixed order so two hints for the same call are byte-identical. */
function optionFlags(params: OutlineHintParams): Array<[string, string]> {
    const flags: Array<[string, string]> = [];
    const positionalIsQuery = queryIsPositional(params);

    if (!positionalIsQuery && params.action === "flow" && params.query !== undefined) {
        flags.push(["--query", params.query]);
    }

    if (positionalIsQuery) {
        for (const target of pathTargets(params)) {
            flags.push(["--path", target]);
        }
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
