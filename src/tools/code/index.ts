import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CancellableLoader, type AutocompleteItem } from "@earendil-works/pi-tui";
import fs from "node:fs";
import path from "node:path";

import type { ContainerState } from "../../modules/sandbox/container/state";
import { isToolDeclared, setPromptSection } from "../../common/prompt-section";
import sandboxConfig from "../../common/config";
import { getUserMemoryDirectory } from "../../common/constants";
import { fileRootsForOperation } from "../../modules/sandbox/file-roots";
import { outlineGuidePrompt } from "./prompt";
import { discoverFiles } from "./discovery";
import { loadParsedFiles } from "./load";
import { artifactBytes, ensureArtifacts, artifactsPresent } from "./semantic/artifacts";
import { effectiveSemanticMode, readConsent, semanticRoot, writeConsent } from "./semantic/config";
import { buildIndex, countEmbeddings, ensureIndexMetadata } from "./semantic";
import { idleRefresh } from "./semantic/idle-refresh";
import { projectRoots, refreshOnce, scanRoot } from "./semantic/refresh";
import { buildConcurrency, refreshConcurrency } from "./semantic/runtime";
import {
    devicePreference,
    llamaArtifacts,
    llamaSupported,
    vulkanDevice,
    vulkanStatus,
    LLAMA_TAG,
} from "./semantic/llamacpp";
import { modelProfile, PROFILES } from "./semantic/profiles";
import { readManifest } from "./semantic/store";
import { OUTLINE_STATUS_KEY } from "./endpoint";
import { startOutlineServer, type OutlineEndpoint } from "./server";
import { createCodeSource, type CodeReadRoots, type CodeSource } from "./source";

/**
 * `outline` — structural navigation without reading whole files, served to a command.
 *
 * The engine answers six questions: `digest` to orient in a module, `search` to find declarations by partial
 * name, doc comment, or literal body text, `show` to extract a named declaration, `usages` to find syntactic
 * occurrences, `deps` for one file's imports and dependents, and `flow` for the call sites of one file or
 * scope. It runs in this process — the parse cache and the embedding runtime live here — and `bin/outline`
 * is the thin client a sandboxed shell runs: one unix socket in the state root, one JSON line each way.
 * Every filesystem read still goes through `CodeSource`, so a container session answers from the same view
 * as `bash` and `read`.
 */
export default function registerOutline(pi: ExtensionAPI, container?: ContainerState): void {
    pi.on("before_agent_start", (event) => {
        // The engine is a command now, so its guide rides with `bash` rather than with a tool of its own.
        if (isToolDeclared(event.systemPromptOptions, "bash")) {
            setPromptSection(event.systemPromptOptions, "outline_guide", outlineGuidePrompt());
        }
    });

    // An idle refresh, so drift is caught while nothing waits on it: at session start (immediately, so the first
    // search of the session is warm) and five minutes after the agent settles. Activity disarms the armed timer;
    // shutdown also aborts a pass already running, because the session's container is reaped underneath it.
    const sourceFor = (ctx: ExtensionContext): Promise<CodeSource> =>
        createCodeSource(ctx, container, codeReadRoots);
    const refresh = idleRefresh({
        pass: (ctx, signal) => backgroundRefresh(ctx, signal, sourceFor),
        onFailure: (ctx, error) => {
            ctx.ui.notify(
                `outline semantic: background refresh stopped (${messageOf(error)})`,
                "warning",
            );
        },
    });

    let endpoint: OutlineEndpoint | undefined;
    const serve = async (ctx: ExtensionContext): Promise<void> => {
        if (endpoint !== undefined) {
            return;
        }

        try {
            endpoint = await startOutlineServer({ ctx, container, readRoots: codeReadRoots });
        } catch (error) {
            ctx.ui.notify(`outline: the command is unavailable (${messageOf(error)})`, "warning");
        }
    };

    pi.on("session_start", (_event, ctx) => {
        // The `outline` command is served from this process, so the socket comes up with the session.
        void serve(ctx);
        void refresh.run(ctx);
    });
    pi.on("agent_settled", (_event, ctx) => {
        refresh.arm(ctx);
    });
    pi.on("agent_start", () => {
        refresh.cancel();
    });
    pi.on("message_start", () => {
        refresh.cancel();
    });
    pi.on("session_shutdown", () => {
        refresh.stop();
        const closing = endpoint;
        endpoint = undefined;
        void closing?.close();
    });

    pi.registerCommand("outline", {
        description: "Outline search: semantic status, opt-in, index build, and purge",
        getArgumentCompletions: (prefix: string): AutocompleteItem[] =>
            completeOutlineArguments(prefix),
        handler: (args, ctx) =>
            handleOutlineCommand(args, ctx, container, () => endpoint?.socketPath),
    });
}

/**
 * One idle semantic pass, driven by the session rather than by a search.
 *
 * A search only notices drift under the path it happened to look at, and only when it was asked — so a refactor
 * could leave the index stale for a whole session. The runner in `semantic/idle-refresh.ts` calls this at session
 * start and when the agent goes idle.
 *
 * It never prompts, never downloads, and never runs when the mode is not `hybrid`: the consent dialog belongs to a
 * turn, and an idle timer must not spend bandwidth. The gates live here rather than in the runner because a pass
 * that bails on one of them must announce and clear nothing — the status entry may belong to a foreground
 * `/outline build` at that moment.
 */
async function backgroundRefresh(
    ctx: ExtensionContext,
    signal: AbortSignal,
    sourceFor: (ctx: ExtensionContext) => Promise<CodeSource>,
): Promise<void> {
    const root = semanticRoot();

    if (effectiveSemanticMode(process.env, readConsent(root)).mode !== "hybrid") {
        return;
    }

    if (!artifactsPresent(root)) {
        return;
    }

    const source = await sourceFor(ctx);
    let announced = false;

    try {
        const outcome = await refreshOnce({
            signal,
            roots: projectRoots({ modelDir: root, cwd: ctx.cwd, sourceKind: source.kind }),
            scan: (indexed) => scanRoot({ source, root: indexed.root, modelDir: root, signal }),
            build: async (indexed, files) => {
                if (!announced) {
                    announced = true;
                    ctx.ui.setStatus(OUTLINE_STATUS_KEY, "outline: refreshing in the background");
                }

                const built = await buildIndex({
                    sourceKind: source.kind,
                    root: indexed.root,
                    modelDir: root,
                    files,
                    signal,
                    // Only the changed files were parsed: pruning against them would delete the rest of the index.
                    prune: false,
                    maxConcurrency: refreshConcurrency(),
                }).catch(() => ({ embedded: 0 }));

                return built.embedded;
            },
        });

        if (outcome.overBudget) {
            ctx.ui.notify(
                `outline semantic: ${outcome.missing} vector${outcome.missing === 1 ? "" : "s"} not indexed; /outline build <path>`,
                "info",
            );

            return;
        }

        if (outcome.rebuilt > 0) {
            ctx.ui.notify(
                `outline semantic: refreshed ${outcome.embedded} vector${outcome.embedded === 1 ? "" : "s"} in the background`,
                "info",
            );
        }
    } finally {
        // Only a pass that set the status may clear it; an abort still lands here, and a rejection from a UI that
        // outlived its session is the runner's to absorb, not this pass's to report.
        if (announced) {
            ctx.ui.setStatus(OUTLINE_STATUS_KEY, undefined);
        }
    }
}

/**
 * Where `outline` may read, beyond the working directory.
 *
 * Exactly what `read`, `grep`, and `find` are allowed to open: the user memory directory (which the memory system
 * tells the agent to load), the roots the user declared in `files.readRoots`, and the runtime resource roots. A
 * declared root that worked for `read` failing here with "path is outside the working directory" was the tool
 * disagreeing with the session about its own files; a memory tree at `.pi/agent/memory` is also the one tree an
 * agent is expected to search. Read at call time, so a config edit or reload is picked up mid-session.
 */
const codeReadRoots: CodeReadRoots = () => [
    getUserMemoryDirectory(),
    ...fileRootsForOperation(sandboxConfig.current, "read"),
];

/** Download size, computed rather than written down: it changes with the model and with the runtime archives. */
const SEMANTIC_MEGABYTES = Math.round(artifactBytes() / 1_048_576);

let downloading: Promise<void> | undefined;

/** Download the runtime and model in the background; lexical search keeps working meanwhile. */
function startArtifactDownload(ctx: ExtensionContext, root: string): void {
    if (downloading !== undefined) {
        return;
    }

    const megabytes = Math.round(artifactBytes() / 1_048_576);
    ctx.ui.notify(
        `outline semantic: downloading ~${megabytes} MB in the background; /outline build <path> when it finishes`,
        "info",
    );
    ctx.ui.setStatus(OUTLINE_STATUS_KEY, "outline: downloading the model");
    downloading = ensureArtifacts({
        dir: root,
        onProgress: (message) => ctx.ui.setStatus(OUTLINE_STATUS_KEY, `outline: ${message}`),
    })
        .then(() => {
            ctx.ui.notify("outline semantic: model ready", "info");
        })
        .catch((error: unknown) => {
            ctx.ui.notify(`outline semantic: ${messageOf(error)}`, "error");
        })
        .finally(() => {
            downloading = undefined;
            ctx.ui.setStatus(OUTLINE_STATUS_KEY, undefined);
        });
}

async function handleOutlineCommand(
    args: string,
    ctx: ExtensionContext,
    container: ContainerState | undefined,
    endpoint: () => string | undefined,
): Promise<void> {
    const { sub, target } = parseOutlineArgs(args);
    const root = semanticRoot();

    if (sub === "on" || sub === "enable") {
        writeConsent({ consent: "enabled", modelId: modelProfile().id }, root);
        startArtifactDownload(ctx, root);

        return;
    }

    if (sub === "off" || sub === "disable") {
        writeConsent({ consent: "never", modelId: modelProfile().id }, root);
        ctx.ui.notify("outline semantic: disabled", "info");

        return;
    }

    if (sub === "purge") {
        fs.rmSync(path.join(root, "index"), { recursive: true, force: true });
        ctx.ui.notify("outline semantic: vector index purged", "info");

        return;
    }

    if (sub === "build") {
        await buildSemanticIndex(ctx, container, target ?? ".", root);

        return;
    }

    if (sub !== "status") {
        ctx.ui.notify(
            `outline: unknown subcommand "${sub}" (status|on|off|build|purge)`,
            "warning",
        );

        return;
    }

    const state = readConsent(root);
    const { mode, source } = effectiveSemanticMode(process.env, state);
    const megabytes = Math.round(artifactBytes() / 1_048_576);
    const sourceKind = container?.active === true ? "container" : "local";

    const profile = modelProfile();

    ctx.ui.notify(
        [
            `outline semantic: mode=${mode} (${source}) · consent=${state.consent}`,
            `model: ${profile.label} · ${profile.dims} dims · PI_CODER_OUTLINE_MODEL=${profile.name}`,
            `profiles: ${PROFILES.map((entry) => entry.name).join(" | ")}`,
            `artifacts: ${artifactsPresent(root) ? "ready" : `not downloaded (≈${megabytes} MB)`}`,
            runtimeStatusLine(root),
            ...indexStatusLines(root, ctx.cwd, sourceKind),
            `command: ${endpoint() ?? "not serving (the session could not open a socket)"}`,
            `build queue: ${buildConcurrency()} request(s) in flight`,
            `state: ${root}`,
        ].join("\n"),
        "info",
    );
}

/**
 * Which backend is on disk, and which one it will use.
 *
 * The old line existed because a missing native runtime was invisible and expensive: the worker fell back to wasm
 * without a word, at ~25x the query cost. The same trap exists here — a Vulkan bundle that cannot see a hardware
 * device turns into a CPU build — so the line reports the bundles found and the device chosen (or that it will be
 * chosen at first use).
 */
function runtimeStatusLine(root: string): string {
    if (!llamaSupported()) {
        return `runtime: no llama.cpp bundle for ${process.platform}/${process.arch} — BM25 only, no embeddings`;
    }

    const archives = llamaArtifacts();
    const present = archives.filter((spec) => {
        try {
            return fs.statSync(path.join(root, spec.path)).size === spec.bytes;
        } catch {
            return false;
        }
    });
    const probe = vulkanStatus();
    const chosen = vulkanDevice();
    const build = devicePreference("build");
    const query = devicePreference("query");
    const resolved =
        probe === undefined || chosen === undefined
            ? probe === undefined
                ? "gpu not probed yet"
                : "no hardware Vulkan device (software rasteriser only)"
            : `hardware Vulkan: ${chosen.id} ${chosen.name}`;

    return (
        `runtime: llama.cpp ${LLAMA_TAG} · ${present.length}/${archives.length} bundles on disk\n` +
        `device: queries=${query === "auto" ? "cpu" : query}, builds=${build === "auto" ? "gpu-if-present" : build} · ${resolved}`
    );
}

interface IndexedNamespace {
    sourceKind?: string;
    root?: string;
    vectors: number;
    builtAt?: string;
}

/**
 * What each namespace covers, and whether this session's own root is among them.
 *
 * `index namespaces: 2` cannot be acted on: a namespace is keyed by *root and source kind*, so an index built for
 * this checkout from a container session is invisible to a local one, and a root with no namespace silently ranks by
 * BM25 alone. Naming the root and the count turns "is hybrid actually on for the tree I am searching?" into a
 * question the status output answers.
 */
function indexStatusLines(root: string, cwd: string, sourceKind: string): string[] {
    const indexRoot = path.join(root, "index");
    const namespaces = fs.existsSync(indexRoot) ? fs.readdirSync(indexRoot) : [];
    const indexed: IndexedNamespace[] = namespaces.flatMap((name) => {
        const manifest = readManifest(path.join(indexRoot, name));

        if (manifest === undefined) {
            return [];
        }

        return [
            {
                sourceKind: manifest.sourceKind,
                root: manifest.root,
                vectors: Object.keys(manifest.entries).length,
                builtAt: manifest.builtAt,
            },
        ];
    });
    const built = indexed
        .flatMap((entry) => (entry.builtAt === undefined ? [] : [entry.builtAt]))
        .toSorted()
        .at(-1);
    const here = path.resolve(cwd);
    const own = indexed.find((entry) => entry.root === here && entry.sourceKind === sourceKind);
    const others = indexed.filter((entry) => entry !== own);
    const lines = [
        `index: ${indexed.length} namespace(s)${built === undefined ? "" : ` · last build ${built}`}`,
    ];

    if (own === undefined) {
        lines.push(
            `  this session: no ${sourceKind} index for ${displayRoot(here, here)} — the first search builds one, or /outline build .`,
        );
    } else {
        lines.push(
            `  this session: ${sourceKind} ${displayRoot(own.root ?? here, here)} · ${countLabel(own.vectors)} vectors`,
        );
    }

    for (const entry of others.slice(0, 3)) {
        lines.push(
            `  ${entry.sourceKind ?? "unrecorded"} ${displayRoot(entry.root ?? "", here)} · ${countLabel(entry.vectors)} vectors`,
        );
    }

    if (others.length > 3) {
        lines.push(`  +${others.length - 3} more namespace(s)`);
    }

    return lines;
}

/** A root as a path the caller recognizes: relative when it is under the cwd, absolute when it is not. */
function displayRoot(root: string, cwd: string): string {
    if (root.length === 0) {
        return "<unrecorded>";
    }

    const relative = path.relative(cwd, root);

    return relative.length === 0 ? "." : relative.startsWith("..") ? root : relative;
}

function countLabel(count: number): string {
    return count >= 1_000 ? `${(count / 1_000).toFixed(1)}k` : String(count);
}

const OUTLINE_SUBCOMMANDS: ReadonlyArray<{
    name: string;
    description: string;
    takesPath: boolean;
}> = [
    { name: "status", description: "Mode, consent, artifacts, and index state", takesPath: false },
    {
        name: "on",
        description: `Enable semantic search and download the model (~${SEMANTIC_MEGABYTES} MB)`,
        takesPath: false,
    },
    { name: "off", description: "Disable semantic search", takesPath: false },
    { name: "build", description: "Embed a directory into the vector index", takesPath: true },
    { name: "purge", description: "Delete the vector index", takesPath: false },
];

/**
 * Argument completions for `/outline`. Items are whole argument strings, like the sandbox command's.
 *
 * A leading `semantic` is accepted (older notes used it) but not suggested: the canonical form is
 * `/outline build <path>`.
 */
export function completeOutlineArguments(prefix: string): AutocompleteItem[] {
    const text = prefix.trimStart();
    const trailingSpace = text.length > 0 && /\s$/.test(text);
    const trimmed = trailingSpace ? text.trimEnd() : text;
    const words = trimmed.length === 0 ? [] : trimmed.split(/\s+/);
    const path = trailingSpace ? words : words.slice(0, -1);
    const partial = trailingSpace ? "" : (words.at(-1) ?? "");
    const normalized = path[0] === "semantic" ? path.slice(1) : path;

    if (normalized.length === 0) {
        return OUTLINE_SUBCOMMANDS.filter((candidate) => candidate.name.startsWith(partial)).map(
            (candidate) => {
                const completed = [...path, candidate.name].join(" ");

                return {
                    value: candidate.takesPath ? `${completed} ` : completed,
                    label: candidate.name,
                    description: candidate.description,
                };
            },
        );
    }

    if (normalized[0] === "build" && normalized.length === 1) {
        return [
            {
                value: [...path, "."].join(" "),
                label: ".",
                description: "Current directory; large builds ask for confirmation first",
            },
        ];
    }

    return [];
}

function parseOutlineArgs(args: string): { sub: string; target?: string } {
    const words = args
        .trim()
        .split(/\s+/)
        .filter((word) => word.length > 0);

    if (words[0] === "semantic" || words[0] === "embeddings" || words[0] === "embed") {
        words.shift();
    }

    return { sub: words[0] ?? "status", target: words[1] };
}

/** Above this many missing vectors, the build asks before spending minutes of compute. */
const BUILD_CONFIRM_THRESHOLD = 200;
/**
 * Measured cost of one vector (head or chunk, ~257 tokens) through llama.cpp on the CPU core count these estimates
 * assume: 0.45 s. A Vulkan device is ~10x faster, so the dialog errs towards a slower promise than it keeps.
 */
const SECONDS_PER_EMBEDDING = 0.45;

/** Rough wall clock for `vectors` left, divided over the requests a CPU build keeps in flight. */
function formatEstimate(vectors: number, concurrency: number): string {
    const seconds = (vectors * SECONDS_PER_EMBEDDING) / Math.max(1, concurrency);

    if (seconds < 3600) {
        return `~${Math.max(1, Math.ceil(seconds / 60))} min`;
    }

    return `~${(seconds / 3600).toFixed(1)} h`;
}

function formatCount(value: number): string {
    return value.toLocaleString("en-US");
}

function plural(value: number, noun: string): string {
    return `${formatCount(value)} ${noun}${value === 1 ? "" : "s"}`;
}

/**
 * Price the build before starting it, then embed whatever the index is missing.
 *
 * Parsing is cheap and needs no model, so the plan is computed first: it tells the user how many vectors
 * would be embedded, how long that takes, and whether a download is still needed. A build that would take
 * minutes, or that has to fetch the model, is confirmed explicitly; only a small incremental build against a warm
 * index proceeds without a dialog.
 */
async function buildSemanticIndex(
    ctx: ExtensionContext,
    container: ContainerState | undefined,
    target: string,
    root: string,
): Promise<void> {
    try {
        const source = await createCodeSource(ctx, container, codeReadRoots);
        const resolved = source.resolvePath(target);
        const discovery = await discoverFiles(source, resolved);
        const batch = await loadParsedFiles(source, discovery.files);

        if (batch.parsed.length === 0) {
            ctx.ui.notify(`outline semantic: no supported declarations under ${target}`, "warning");

            return;
        }

        const plan = countEmbeddings({
            sourceKind: source.kind,
            root: resolved,
            modelDir: root,
            files: batch.parsed,
        });

        if (plan.missing === 0) {
            // An index from before the header recorded its root works via the legacy fallback, but only a
            // stamped root enables staleness reporting and subdirectory refreshes. No embedding happens here.
            ensureIndexMetadata({ sourceKind: source.kind, root: resolved, modelDir: root });
            ctx.ui.notify(`outline semantic: index is current (${plan.live} vectors)`, "info");

            return;
        }

        if (!(await confirmBuild(ctx, root, plan.missing))) {
            return;
        }

        const controller = new AbortController();
        const concurrency = Math.max(1, Math.min(buildConcurrency(), batch.parsed.length));
        let loader: CancellableLoader | undefined;
        let filesLeft = plan.files;
        let vectorsLeft = plan.missing;
        const compose = (): string =>
            `Building embeddings for ${plural(plan.files, "file")} (${plural(filesLeft, "file")} left; estimate ${formatEstimate(vectorsLeft, concurrency)})`;
        let message = compose();

        // Track the latest message even before the loader exists: a download starts synchronously.
        const progress = (next: string): void => {
            message = next;
            loader?.setMessage(`${next} (esc cancels)`);
        };
        const render = (): void => progress(compose());

        const work = (async () => {
            if (!artifactsPresent(root)) {
                const megabytes = Math.round(artifactBytes() / 1_048_576);

                progress(`downloading the model (~${megabytes} MB)`);
                ctx.ui.notify(`outline semantic: downloading ~${megabytes} MB first`, "info");
                await ensureArtifacts({
                    dir: root,
                    onProgress: (message) => progress(message),
                });
            }

            writeConsent({ consent: "enabled", modelId: modelProfile().id }, root);

            const step = Math.max(1, Math.ceil(plan.missing / 50));
            let reported = 0;

            return buildIndex({
                sourceKind: source.kind,
                root: resolved,
                modelDir: root,
                files: batch.parsed,
                signal: controller.signal,
                onProgress: (done, total) => {
                    vectorsLeft = Math.max(0, total - done);

                    if (done === total) {
                        progress(
                            `Building embeddings for ${plural(plan.files, "file")} (finishing)`,
                        );

                        return;
                    }

                    if (done - reported >= step) {
                        reported = done;
                        render();
                    }
                },
                onFile: (done, total) => {
                    filesLeft = Math.max(0, total - done);
                    render();
                },
            });
        })();

        // The loader attaches its own handlers; this keeps an early rejection from going unhandled.
        void work.catch(() => undefined);

        if (ctx.mode === "tui") {
            try {
                await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
                    loader = new CancellableLoader(
                        tui,
                        (text) => theme.fg("accent", text),
                        (text) => theme.fg("muted", text),
                        `${message} (esc cancels)`,
                    );
                    loader.onAbort = () => {
                        progress("cancelling");
                        controller.abort();
                    };

                    const finish = (): void => {
                        loader = undefined;
                        done();
                    };

                    void work.then(finish, finish);
                    loader.start();

                    return loader;
                });
            } catch {
                // A closed interactive area must not cancel the build; it keeps running and reports itself.
            }
        }

        let result: Awaited<typeof work>;

        try {
            result = await work;
        } catch (error) {
            if (controller.signal.aborted) {
                ctx.ui.notify(
                    "outline semantic: build cancelled; finished shards stay indexed",
                    "info",
                );

                return;
            }

            throw error;
        }

        ctx.ui.notify(
            `outline semantic: ${result.embedded} embedded, ${result.live} vectors indexed`,
            "info",
        );
    } catch (error) {
        ctx.ui.notify(`outline semantic: ${messageOf(error)}`, "error");
    }
}

async function confirmBuild(
    ctx: ExtensionContext,
    root: string,
    missing: number,
): Promise<boolean> {
    const cached = artifactsPresent(root);
    const consent = readConsent(root).consent;

    if (cached && consent === "enabled" && missing <= BUILD_CONFIRM_THRESHOLD) {
        return true;
    }

    if (ctx.hasUI !== true) {
        ctx.ui.notify("outline: run /outline on first, then /outline build <path>", "warning");

        return false;
    }

    const concurrency = buildConcurrency();
    const minutes = Math.max(1, Math.ceil((missing * SECONDS_PER_EMBEDDING) / concurrency / 60));
    const megabytes = cached ? 0 : Math.round(artifactBytes() / 1_048_576);
    const download = megabytes > 0 ? `, ≈${megabytes} MB download` : "";
    let choice: string | undefined;

    try {
        choice = await ctx.ui.select(`Embed ${missing} vectors`, [
            `Build now (~${minutes} min${download})`,
            "Cancel",
        ]);
    } catch {
        return false;
    }

    return choice?.startsWith("Build now") === true;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
