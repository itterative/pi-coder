#!/usr/bin/env node
// The `outline` command: a thin client for the code engine that a pi session already runs.
//
// The engine cannot be started here. It needs the extension's warm parse cache, the embedding runtime, and
// the session's own filesystem view, and a fresh Node process loading the parsers costs more than most
// questions do. So this file only parses argv, connects to the unix socket the session published in
// PI_CODER_OUTLINE_SOCKET, writes one JSON line, and prints the answer. Keep it dependency-free: it is
// launched by a sandboxed shell and must start in milliseconds.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const PROTOCOL = 2;

const ACTIONS = {
    digest: {
        summary: "Map a file or directory: declarations, test suites, call sites",
        usage: "digest [path...]",
    },
    search: {
        summary: "Find declarations by name, doc text, or literal body text",
        usage: "search <query>",
    },
    show: {
        summary: "Print the body of one or more named declarations",
        usage: "show <symbols>",
    },
    usages: {
        summary: "List syntactic occurrences: def, call, or ref",
        usage: "usages <symbols>",
    },
    deps: { summary: "One file's imports and the files that import it", usage: "deps <file>" },
    flow: {
        summary: "The call sites of a file or scope, grouped by the scope they belong to",
        usage: "flow [path...]",
    },
};

const VALUE_OPTIONS = new Set([
    "--path",
    "--query",
    "--detail",
    "--kind",
    "--within",
    "--limit",
    "--offset",
]);
const BOOLEAN_OPTIONS = new Set(["--json", "--timing", "--help", "-h"]);

const HELP = `usage: outline <command> [options]

Commands:
${Object.values(ACTIONS)
    .map((action) => `  ${action.usage.padEnd(24)}${action.summary}`)
    .join("\n")}

Options:
  --path <path>    Target file, directory, or rg-style pattern; repeat for several paths (default: .)
  --query <text>   flow only: the scope whose call sites to list
  --detail <mode>  digest: files | signatures | full; show: signatures | full
  --kind <kind>    digest/search: a declaration kind; usages: def | call | ref
  --within <w>     search/usages: one file's imports, or dependents:<file>
  --limit <n>      Maximum result size in characters (default 4000)
  --offset <n>     Continue a result cut by the limit
  --json           Print the whole response as JSON, for jq
  --timing         Append where the call spent its time
  -h, --help       This text

Option values may be written as --flag value or --flag=value.

Environment:
  PI_CODER_OUTLINE_SOCKET  The serving pi session; set automatically inside pi-coder.

Examples:
  outline digest src/auth
  outline digest src/tools src/modules
  outline digest src --detail=files
  outline search "peer table" --path src
  outline show "Auth::login" --detail=signatures
  outline usages "Auth::login" --kind=call
  outline flow src/auth/socket.ts
  outline digest src --limit 20000 | head -60
`;

function fail(exitCode, message) {
    process.stderr.write(`${message}\n`);

    process.exit(exitCode);
}

function usage(message) {
    fail(2, `outline: ${message}\n\n${HELP}`);
}

function parseArgs(argv) {
    const options = { json: false, timing: false, positionals: [], paths: [] };
    let action;

    for (let index = 0; index < argv.length; index++) {
        const word = argv[index];

        if (word === "--") {
            options.positionals.push(...argv.slice(index + 1));
            break;
        }

        if (BOOLEAN_OPTIONS.has(word)) {
            if (word === "--json") {
                options.json = true;
            } else if (word === "--timing") {
                options.timing = true;
            } else {
                options.help = true;
            }

            continue;
        }

        const equals = word.startsWith("--") ? word.indexOf("=") : -1;
        const name = equals > 0 ? word.slice(0, equals) : word;

        if (VALUE_OPTIONS.has(name)) {
            const value = equals > 0 ? word.slice(equals + 1) : argv[index + 1];

            if (value === undefined) {
                usage(`${name} needs a value`);
            }

            if (name === "--path") {
                options.paths.push(value);
            } else {
                options[name.slice(2)] = value;
            }

            if (equals < 0) {
                index++;
            }

            continue;
        }

        if (word.startsWith("-") && word !== "-") {
            usage(`unknown option ${word}`);
        }

        if (action === undefined) {
            action = word;
        } else {
            options.positionals.push(word);
        }
    }

    return { action, options };
}

function parseNumber(name, value) {
    if (value === undefined) {
        return undefined;
    }

    const number = Number(value);

    if (!Number.isFinite(number) || number < 0) {
        usage(`--${name} must be a non-negative number`);
    }

    return Math.floor(number);
}

/** Build the request, or exit with a usage error when the argv cannot name one. */
function buildRequest(action, options) {
    if (action === "help" || options.help) {
        process.stdout.write(HELP);
        process.exit(0);
    }

    if (action === undefined) {
        usage("name a command");
    }

    if (!(action in ACTIONS)) {
        usage(`unknown command ${action}`);
    }

    const positionals = options.positionals;
    const request = {
        v: PROTOCOL,
        action,
        cwd: process.cwd(),
        query: options.query,
        detail: options.detail,
        kind: options.kind,
        within: options.within,
        limit: parseNumber("limit", options.limit),
        offset: parseNumber("offset", options.offset),
        timing: options.timing || undefined,
    };

    const setPaths = (values) => {
        if (values.length === 1) {
            request.path = values[0];
        } else if (values.length > 1) {
            request.paths = values;
        }
    };

    // How positionals combine is the one thing the flags cannot express: a query is a phrase, a selector
    // list is comma-joined (the engine splits at top-level commas), and a target is one or more paths.
    if (action === "search" || action === "show" || action === "usages") {
        if (positionals.length > 0) {
            if (request.query !== undefined) {
                usage("give the query once: positionally or with --query");
            }

            request.query = positionals.join(action === "search" ? " " : ", ");
        }

        if (request.query === undefined) {
            usage(`${action} needs ${action === "search" ? "a query" : "a symbol"}`);
        }

        setPaths(options.paths);
    } else if (action === "digest" || action === "flow") {
        setPaths([...positionals, ...options.paths]);
    } else if (action === "deps") {
        const paths = [...positionals, ...options.paths];

        if (paths.length > 1) {
            usage("deps takes one file");
        }

        setPaths(paths);

        if (request.path === undefined) {
            usage("deps needs a file, e.g. outline deps src/index.ts");
        }
    }

    if (
        request.query !== undefined &&
        action !== "flow" &&
        !["search", "show", "usages"].includes(action)
    ) {
        usage(`--query applies to flow, not ${action}`);
    }

    if (
        request.detail !== undefined &&
        request.detail !== "files" &&
        request.detail !== "signatures" &&
        request.detail !== "full"
    ) {
        usage("--detail takes files, signatures, or full");
    }

    if (request.detail === "files" && action !== "digest") {
        usage("--detail files applies to digest");
    }

    if (request.within !== undefined && action !== "search" && action !== "usages") {
        usage(`--within applies to search and usages, not ${action}`);
    }

    return request;
}

/** The state root the session writes its socket into, mirroring the extension's own default. */
function stateDirectory() {
    if (process.env.PI_CODER_STATE_DIR) {
        return process.env.PI_CODER_STATE_DIR;
    }

    const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");

    return path.join(agentDir, "pi-coder");
}

/**
 * Find the engine. A sandboxed command is given the socket in its environment; a human's shell falls back
 * to the state root's `run/` directory, which is unambiguous while one session is running.
 */
function endpoint() {
    if (process.env.PI_CODER_OUTLINE_SOCKET) {
        return process.env.PI_CODER_OUTLINE_SOCKET;
    }

    const runDir = path.join(stateDirectory(), "run");
    let entries;

    try {
        entries = fs
            .readdirSync(runDir)
            .filter((name) => /^outline-\d+\.sock$/.test(name))
            .map((name) => path.join(runDir, name));
    } catch {
        entries = [];
    }

    if (entries.length === 0) {
        fail(
            3,
            "outline: no pi session is serving this state root — the engine runs inside pi, so start pi first",
        );
    }

    if (entries.length > 1) {
        fail(
            3,
            `outline: ${entries.length} pi sessions are serving this state root; set PI_CODER_OUTLINE_SOCKET to one of:\n  ${entries.join("\n  ")}`,
        );
    }

    return entries[0];
}

function send(socketPath, request) {
    return new Promise((resolve, reject) => {
        const socket = net.connect(socketPath);
        let buffer = "";

        socket.setEncoding("utf8");
        socket.on("connect", () => {
            socket.write(`${JSON.stringify(request)}\n`);
        });
        socket.on("data", (chunk) => {
            buffer += chunk;
        });
        socket.on("end", () => {
            resolve(buffer);
        });
        socket.on("error", (error) => {
            reject(error);
        });
    });
}

async function main() {
    const { action, options } = parseArgs(process.argv.slice(2));
    const request = buildRequest(action, options);
    const socketPath = endpoint();
    let raw;

    try {
        raw = await send(socketPath, request);
    } catch (error) {
        const code = error?.code;

        if (code === "ENOENT" || code === "ECONNREFUSED") {
            fail(
                3,
                `outline: ${socketPath} is not answering — the pi session that owned it is gone (start pi, or unset PI_CODER_OUTLINE_SOCKET)`,
            );
        }

        fail(3, `outline: cannot reach the engine at ${socketPath}: ${error?.message ?? error}`);
    }

    let response;

    try {
        response = JSON.parse(raw);
    } catch {
        fail(3, "outline: the engine sent a malformed response");
    }

    if (options.json) {
        process.stdout.write(`${JSON.stringify(response)}\n`);
    } else if (response.ok) {
        process.stdout.write(`${response.text}\n`);
    } else {
        process.stdout.write(`${response.error}\n`);
    }

    process.exit(response.ok ? 0 : 1);
}

await main();
