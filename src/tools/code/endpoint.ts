import fs from "node:fs";
import path from "node:path";

import { PI_CODER_STATE_DIR } from "../../common/constants";
import type { CodeAction, CodeDetail, CodeToolParams, KindFilter } from "./types";

/**
 * The wire between the CLI and the engine.
 *
 * The engine is not reusable inside a sandboxed command: it needs the extension's warm parse cache, the
 * embedding runtime, and the session's own view of the filesystem, and standing it up costs more than the
 * question. So a command runs a thin client that connects back to the process that is already serving the
 * session. A unix socket is the transport because both sandbox backends mount pi-coder's state root and a
 * read-only mount is enough to `connect()` — no loopback port, no network namespace, no posture change, and
 * it keeps working for a read-only child whose container is `--network=none`.
 *
 * The socket is per process, not per session: one engine, one cache, one embedding server. A request names
 * the working directory it was sent from, and the server accepts it only inside the roots this process
 * serves (`outlineServerRoots`).
 */
export const OUTLINE_ENDPOINT_ENV = "PI_CODER_OUTLINE_SOCKET";

/** Footer status entry shared by background downloads, builds, and refreshes; one line, cleared when idle. */
export const OUTLINE_STATUS_KEY = "outline";

/** Protocol version. A mismatch is a stale CLI behind an updated extension, not a parse error. */
export const OUTLINE_PROTOCOL_VERSION = 2;

/** One shot per connection: a CLI call opens, sends one line, and reads one line back. */
export const OUTLINE_MAX_REQUEST_BYTES = 64 * 1024;

const OUTLINE_ACTIONS = new Set<CodeAction>(["digest", "search", "show", "usages", "deps", "flow"]);

/** Where `run/` lives: one directory under the state root, mode 0700. */
function outlineRunDirectory(stateDir: string = PI_CODER_STATE_DIR): string {
    return path.join(stateDir, "run");
}

/** The socket for one engine process. The pid keeps two pi sessions from fighting over one name. */
export function outlineSocketPath(
    pid: number = process.pid,
    stateDir: string = PI_CODER_STATE_DIR,
): string {
    return path.join(outlineRunDirectory(stateDir), `outline-${pid}.sock`);
}

/** A request as the CLI writes it. */
export interface OutlineRequest extends CodeToolParams {
    v: number;
    /** The directory the command was run from; the server confines every path to it and its roots. */
    cwd: string;
    /** Append the engine's timing line to the text. */
    timing?: boolean;
}

/** A response as the server writes it. */
export type OutlineResponse =
    | {
          v: number;
          ok: true;
          text: string;
          details: Record<string, unknown>;
      }
    | { v: number; ok: false; error: string };

/** Sort a `--kind` value into the axis the action expects. The action does the real routing. */
function parseKind(value: string | undefined): KindFilter | undefined {
    return value === undefined || value.length === 0 ? undefined : (value as KindFilter);
}

/** Whether a value names one of the actions; the CLI checks this before it connects. */
function isOutlineAction(value: string): value is CodeAction {
    return OUTLINE_ACTIONS.has(value as CodeAction);
}

/** Parse one request line. Returns the request, or the reason it cannot be served. */
export function parseOutlineRequest(line: string): OutlineRequest | string {
    let raw: unknown;

    try {
        raw = JSON.parse(line);
    } catch {
        return "# outline: the request was not JSON";
    }

    if (typeof raw !== "object" || raw === null) {
        return "# outline: the request was not an object";
    }

    const record = raw as Record<string, unknown>;

    if (record.v !== OUTLINE_PROTOCOL_VERSION) {
        return `# outline: protocol ${String(record.v)} is not ${OUTLINE_PROTOCOL_VERSION}; restart the CLI's session`;
    }

    if (typeof record.action !== "string" || !isOutlineAction(record.action)) {
        return "# outline: the request names no action";
    }

    if (typeof record.cwd !== "string" || !path.isAbsolute(record.cwd)) {
        return "# outline: the request names no absolute working directory";
    }

    const strings = ["path", "query", "detail", "kind", "within"];

    for (const key of strings) {
        if (record[key] !== undefined && typeof record[key] !== "string") {
            return `# outline: ${key} must be a string`;
        }
    }

    if (
        record.paths !== undefined &&
        (!Array.isArray(record.paths) || record.paths.some((entry) => typeof entry !== "string"))
    ) {
        return "# outline: paths must be an array of strings";
    }

    for (const key of ["limit", "offset"]) {
        if (record[key] !== undefined && typeof record[key] !== "number") {
            return `# outline: ${key} must be a number`;
        }
    }

    return {
        v: OUTLINE_PROTOCOL_VERSION,
        action: record.action,
        cwd: path.resolve(record.cwd),
        path: record.path as string | undefined,
        paths: record.paths as string[] | undefined,
        query: record.query as string | undefined,
        detail: record.detail as CodeDetail | undefined,
        limit: record.limit as number | undefined,
        offset: record.offset as number | undefined,
        kind: parseKind(record.kind as string | undefined),
        within: record.within as string | undefined,
        timing: record.timing === true,
    };
}

/**
 * The roots a request may name a working directory in.
 *
 * The session's own cwd and the roots `read`, `grep`, and `find` already honour, plus the state root's
 * `workspaces/` directory, because an isolated child runs in a checkout there and reaches the same engine
 * from its own bash. A directory outside this set is refused: the engine reads with its own confinement,
 * so accepting an arbitrary `cwd` would be a read channel nobody granted.
 */
export function isWithinRoots(cwd: string, roots: readonly string[]): boolean {
    const candidate = realPathOrResolved(cwd);

    return roots.some((root) => {
        const base = realPathOrResolved(root);
        const relative = path.relative(base, candidate);

        return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
    });
}

/** A root that does not exist cannot authorize anything, and must not make the process cwd the base. */
function realPathOrResolved(target: string): string {
    try {
        return fs.realpathSync(target);
    } catch {
        return path.resolve(target);
    }
}
