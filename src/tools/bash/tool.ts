import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";

/**
 * pi's own bash tool definition, marked to run one call at a time.
 *
 * pi executes tool calls from one assistant message in parallel unless a tool in the batch declares
 * `executionMode: "sequential"`; then the whole batch runs in assistant source order. Agents routinely
 * assume their bash calls are sequential, so pi-coder registers this override in the parent and in every
 * child that has bash. Schema, execution, truncation, renderers, and prompt contribution stay pi's own.
 */
export function createSequentialBashToolDefinition(): ReturnType<typeof createBashToolDefinition> {
    return {
        ...createBashToolDefinition(process.cwd()),
        executionMode: "sequential",
    };
}
