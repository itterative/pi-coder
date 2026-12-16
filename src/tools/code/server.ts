import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { PI_CODER_EXTENSION_DIR, PI_CODER_WORKSPACES_DIR } from "../../common/constants";
import type { ContainerState } from "../../modules/sandbox/container/state";
import { dispatchAction, failureText } from "./actions";
import {
    OUTLINE_ENDPOINT_ENV,
    OUTLINE_MAX_REQUEST_BYTES,
    OUTLINE_PROTOCOL_VERSION,
    OUTLINE_STATUS_KEY,
    isWithinRoots,
    outlineSocketPath,
    parseOutlineRequest,
    type OutlineResponse,
} from "./endpoint";
import { MIN_CHAR_LIMIT } from "./languages";
import { artifactBytes } from "./semantic/artifacts";
import { effectiveSemanticMode, readConsent, semanticRoot } from "./semantic/config";
import { createSemanticSearch } from "./semantic";
import type { SemanticSearch } from "./semantic/types";
import { createCodeSource, type CodeReadRoots } from "./source";
import { CallTiming, describeTiming } from "./timing";

/**
 * The engine's front door for the `outline` command.
 *
 * Starts a unix socket in the state root and serves one request per connection: parse, confine, run the
 * action, answer. The socket path is exported as `PI_CODER_OUTLINE_SOCKET`, which is how a command in a
 * sandbox — or on the host — finds the process that already holds the parse cache and the embedding
 * runtime.
 *
 * The server never prompts. A bash command that opens a modal dialog would race the command that is
 * waiting on it, and the consent decision belongs to `/outline on`, not to a search; without consent the
 * search answers lexically and says how to enable the semantic channel.
 */

/** How long a client may hold a connection open without sending a request line. */
const OUTLINE_IDLE_TIMEOUT_MS = 120_000;

export interface OutlineEndpoint {
    readonly socketPath: string;
    close(): Promise<void>;
}

export interface OutlineServerOptions {
    /** The serving session. Its cwd and roots define what a request may name. */
    ctx: ExtensionContext;
    container?: ContainerState;
    /** Extra read roots the session already honours, read per request so a config edit lands. */
    readRoots: CodeReadRoots;
    /** Injected by tests; defaults to the process state root. */
    stateDir?: string;
}

export async function startOutlineServer(options: OutlineServerOptions): Promise<OutlineEndpoint> {
    const socketPath = outlineSocketPath(process.pid, options.stateDir);

    fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    removeStaleSocket(socketPath);

    const server = net.createServer((socket) => {
        serveConnection(socket, options);
    });

    await listen(server, socketPath);

    // Only the owning user may talk to the engine: the state root is shared by everything this user runs,
    // and a socket another account can open would be a read surface its owner never granted.
    fs.chmodSync(socketPath, 0o600);

    // The discovery channel for host commands, which inherit this process's environment. The sandbox
    // backends pass it through explicitly (`DEFAULT_ENV_KEYS`) so a child's command finds it too.
    process.env[OUTLINE_ENDPOINT_ENV] = socketPath;

    // The command itself: this checkout's `bin/` is mounted into every sandbox, so naming it here is enough
    // for bwrap (whose PATH carries it through), while the container joins it to the image's own PATH
    // (`dispatch.mjs`). Prepending is idempotent because a second start would otherwise repeat the entry.
    const binDir = path.join(PI_CODER_EXTENSION_DIR, "bin");
    process.env.PI_CODER_BIN_DIR = binDir;
    process.env.PATH = prependPath(binDir, process.env.PATH);

    return {
        socketPath,
        close: async () => {
            // The name goes first: a resumed session may bind the same (pid-named) path before this drain
            // finishes, and an unlink afterwards would delete the new socket.
            fs.rmSync(socketPath, { force: true });

            await new Promise<void>((resolve) => {
                server.close(() => resolve());
            });

            if (process.env[OUTLINE_ENDPOINT_ENV] === socketPath) {
                delete process.env[OUTLINE_ENDPOINT_ENV];
            }
        },
    };
}

/**
 * Add a directory to `PATH` once, keeping the rest of the search path untouched.
 *
 * A second server start in the same process (a resumed session) must not stack the entry, and an empty
 * `PATH` must still produce a usable one.
 */
function prependPath(directory: string, current: string | undefined): string {
    const parts = (current ?? "").split(path.delimiter).filter((entry) => entry.length > 0);

    if (parts.includes(directory)) {
        return parts.join(path.delimiter);
    }

    return [directory, ...parts].join(path.delimiter);
}

/** `listen` reports a bind failure through its callback, not by rejecting, so adapt it to a promise. */
function listen(
    server: net.Server,
    socketPath: string,
): Promise<void> {
    return new Promise((resolve, reject) => {
        const onceError = (error: Error): void => {
            server.removeListener("listening", onceListening);
            reject(error);
        };
        const onceListening = (): void => {
            server.removeListener("error", onceError);
            resolve();
        };

        server.once("error", onceError);
        server.once("listening", onceListening);
        server.listen(socketPath);
    });
}

/** A socket file left by a killed process still exists but accepts nothing. Taking the name is safe. */
function removeStaleSocket(socketPath: string): void {
    try {
        if (fs.lstatSync(socketPath).isSocket()) {
            fs.rmSync(socketPath, { force: true });
        }
    } catch {
        // ENOENT is the normal case: nothing to clear.
    }
}

function serveConnection(socket: net.Socket, options: OutlineServerOptions): void {
    let buffer = "";
    let answered = false;
    const controller = new AbortController();

    socket.setEncoding("utf8");
    socket.setTimeout(OUTLINE_IDLE_TIMEOUT_MS, () => socket.destroy());
    socket.on("error", () => {
        controller.abort();
    });
    socket.on("close", () => {
        controller.abort();
    });

    const answer = (response: OutlineResponse): void => {
        if (answered) {
            return;
        }

        answered = true;
        socket.end(`${JSON.stringify(response)}\n`);
    };

    socket.on("data", (chunk: string) => {
        if (answered) {
            return;
        }

        buffer += chunk;

        if (buffer.length > OUTLINE_MAX_REQUEST_BYTES) {
            answer({
                v: OUTLINE_PROTOCOL_VERSION,
                ok: false,
                error: "# outline: the request is too large",
            });

            return;
        }

        const newline = buffer.indexOf("\n");

        if (newline < 0) {
            return;
        }

        // From here the client is waiting on the engine, not idling: a cold semantic build can take minutes
        // and must not be cut off by the idle guard that exists for a connection that never spoke.
        socket.setTimeout(0);
        void respond(options, buffer.slice(0, newline), controller.signal).then(answer);
    });
}

async function respond(
    options: OutlineServerOptions,
    line: string,
    signal: AbortSignal,
): Promise<OutlineResponse> {
    const request = parseOutlineRequest(line);

    if (typeof request === "string") {
        return { v: OUTLINE_PROTOCOL_VERSION, ok: false, error: request };
    }

    const roots = serverRoots(options.ctx, options.readRoots);

    if (!isWithinRoots(request.cwd, roots)) {
        return {
            v: OUTLINE_PROTOCOL_VERSION,
            ok: false,
            error: `# outline: ${request.cwd} is outside this session's readable roots`,
        };
    }

    const timing = new CallTiming();

    try {
        const source = await createCodeSource(
            options.ctx,
            options.container,
            options.readRoots,
            request.cwd,
        );
        const semantic = request.action === "search" ? prepareSemantic(options.ctx) : undefined;
        const result = await dispatchAction(
            source,
            { ...request, limit: clampLimit(request.limit) },
            signal,
            semantic,
            timing,
        );
        const text =
            request.timing === true
                ? `${result.text}\n\n${describeTiming(timing.snapshot())}`
                : result.text;

        return {
            v: OUTLINE_PROTOCOL_VERSION,
            ok: true,
            text,
            details: result.details as unknown as Record<string, unknown>,
        };
    } catch (error) {
        if (signal.aborted) {
            return { v: OUTLINE_PROTOCOL_VERSION, ok: false, error: "# outline: cancelled" };
        }

        return { v: OUTLINE_PROTOCOL_VERSION, ok: false, error: failureText(request, error) };
    }
}

/**
 * The directories a request may name as its working directory.
 *
 * The session's own cwd, the roots the file tools already read (the caller's `readRoots` adds the memory
 * tree and the user's declared read roots), and pi-coder's `workspaces/` tree, where an isolated child's
 * checkout lives. Nothing else: the engine reads with its own confinement, so accepting an arbitrary cwd
 * would be a read channel no capability granted.
 */
function serverRoots(ctx: ExtensionContext, readRoots: CodeReadRoots): string[] {
    return [ctx.cwd, PI_CODER_WORKSPACES_DIR, ...readRoots()];
}

/**
 * The semantic channel for one request, without the first-search consent dialog.
 *
 * `mode` and consent are read per call, so `/outline on` in another window takes effect on the next
 * search. When consent is still `unset`, the hint the action appends says how to enable it.
 */
function prepareSemantic(ctx: ExtensionContext): SemanticSearch | undefined {
    const root = semanticRoot();
    const state = readConsent(root);
    const { mode } = effectiveSemanticMode(process.env, state);

    if (mode === "off") {
        return undefined;
    }

    const megabytes = Math.round(artifactBytes() / 1_048_576);
    let noticedAt = 0;

    return createSemanticSearch({
        mode,
        modelDir: root,
        hint:
            mode === "hybrid" || state.consent === "never"
                ? undefined
                : `# semantic: /outline on downloads a ~${megabytes} MB model once and ranks by meaning`,
        onStale: ({ missing, refreshing, initial }) => {
            const count = `${missing} vector${missing === 1 ? "" : "s"}`;

            if (refreshing) {
                setStatus(
                    ctx,
                    initial === true
                        ? `outline: indexing ${count}`
                        : `outline: refreshing ${count}`,
                );
            }

            if (Date.now() - noticedAt < 60_000) {
                return;
            }

            noticedAt = Date.now();
            notify(
                ctx,
                refreshing
                    ? initial === true
                        ? `outline semantic: indexing ${count} for this path in the background`
                        : `outline semantic: refreshing ${count} in the background`
                    : `outline semantic: ${count} are not indexed; /outline build <path>`,
            );
        },
        onRefreshDone: () => {
            setStatus(ctx, undefined);
        },
    });
}

/** The action's own floor and ceiling, applied once at the edge, exactly as the tool schema did. */
function clampLimit(limit: number | undefined): number | undefined {
    if (limit === undefined) {
        return undefined;
    }

    return Math.min(1_000_000, Math.max(MIN_CHAR_LIMIT, Math.floor(limit)));
}

/** A status write from a background request must not take a session down with it. */
function setStatus(ctx: ExtensionContext, text: string | undefined): void {
    try {
        ctx.ui.setStatus(OUTLINE_STATUS_KEY, text);
    } catch {
        // The session this request belonged to has already closed.
    }
}

function notify(ctx: ExtensionContext, text: string): void {
    try {
        ctx.ui.notify(text, "info");
    } catch {
        // Same: a closed UI is not the request's failure to report.
    }
}
