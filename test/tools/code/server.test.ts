import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
    OUTLINE_PROTOCOL_VERSION,
    isWithinRoots,
    outlineSocketPath,
    parseOutlineRequest,
} from "../../../src/tools/code/endpoint";
import { startOutlineServer, type OutlineEndpoint } from "../../../src/tools/code/server";
import { stubContext } from "../../helpers/pi-stub";

const CLI = path.join(process.cwd(), "bin", "outline.mjs");

const ENDPOINT_ENV = ["PI_CODER_OUTLINE_SOCKET", "PI_CODER_BIN_DIR", "PATH"] as const;

let endpoint: OutlineEndpoint | undefined;
let root: string | undefined;
const saved = new Map<string, string | undefined>();

function saveEnv(): void {
    saved.clear();

    for (const key of ENDPOINT_ENV) {
        saved.set(key, process.env[key]);
    }
}

function restoreEnv(): void {
    for (const [key, value] of saved) {
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }
}

/** A checkout with one TypeScript file and one Markdown file, so every action has something to answer. */
function makeRoot(): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "outline-cli-"));

    fs.mkdirSync(path.join(directory, "src"), { recursive: true });
    fs.writeFileSync(
        path.join(directory, "src", "auth.ts"),
        [
            "export interface Session { id: string }",
            "",
            "export class Auth {",
            "    login(user: string): Session {",
            ...Array.from({ length: 40 }, (_, index) => `        // step ${String(index + 1)}`),
            "        return { id: user };",
            "    }",
            "}",
            "",
        ].join("\n"),
    );
    fs.writeFileSync(path.join(directory, "README.md"), "# Demo\n\nA demo checkout.\n");

    return directory;
}

async function serve(cwd: string): Promise<OutlineEndpoint> {
    saveEnv();

    endpoint = await startOutlineServer({
        ctx: stubContext({ cwd }),
        readRoots: () => [],
        stateDir: path.join(cwd, ".state"),
    });

    return endpoint;
}

/**
 * Run the real command against the real server.
 *
 * Asynchronous on purpose: the engine lives in this process, so a `spawnSync` would block the event loop that
 * has to answer the child and deadlock until the spawn timeout.
 */
function cli(
    args: string[],
    cwd: string,
    env: Record<string, string> = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [CLI, ...args], {
            cwd,
            env: { ...process.env, ...env },
        });
        let stdout = "";
        let stderr = "";

        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            stdout += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
            stderr += chunk;
        });
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
}

afterEach(async () => {
    await endpoint?.close();
    endpoint = undefined;

    if (root !== undefined) {
        fs.rmSync(root, { recursive: true, force: true });
        root = undefined;
    }

    restoreEnv();
});

describe("outline request parsing", () => {
    it("accepts a complete request and resolves its working directory", () => {
        const request = parseOutlineRequest(
            JSON.stringify({
                v: OUTLINE_PROTOCOL_VERSION,
                action: "search",
                cwd: "/tmp/project",
                query: "peer",
                limit: 200,
            }),
        );

        expect(typeof request).not.toBe("string");
        expect(typeof request === "string" ? "" : request.action).toBe("search");
        expect(typeof request === "string" ? "" : request.limit).toBe(200);
    });

    it("refuses a relative working directory, a bad action, and a stale protocol", () => {
        const base = { v: OUTLINE_PROTOCOL_VERSION, action: "digest", cwd: "/tmp/p" };

        expect(parseOutlineRequest(JSON.stringify({ ...base, cwd: "relative/path" }))).toContain(
            "absolute working directory",
        );
        expect(parseOutlineRequest(JSON.stringify({ ...base, action: "frobnicate" }))).toContain(
            "names no action",
        );
        expect(parseOutlineRequest(JSON.stringify({ ...base, v: 0 }))).toContain("protocol");
        expect(parseOutlineRequest("not json")).toContain("not JSON");
    });

    it("accepts repeatable paths as a string array", () => {
        const request = parseOutlineRequest(
            JSON.stringify({
                v: OUTLINE_PROTOCOL_VERSION,
                action: "digest",
                cwd: "/tmp/project",
                paths: ["src", "lib"],
            }),
        );

        expect(typeof request === "string" ? "" : request.paths).toEqual(["src", "lib"]);
        expect(
            parseOutlineRequest(
                JSON.stringify({
                    v: OUTLINE_PROTOCOL_VERSION,
                    action: "digest",
                    cwd: "/tmp/project",
                    paths: ["src", 2],
                }),
            ),
        ).toContain("paths must be an array of strings");
    });

    it("confines a working directory to a root, and escapes are refused", () => {
        expect(isWithinRoots("/tmp/project/src", ["/tmp/project"])).toBe(true);
        expect(isWithinRoots("/tmp/project", ["/tmp/project"])).toBe(true);
        expect(isWithinRoots("/tmp/project/../etc", ["/tmp/project"])).toBe(false);
        expect(isWithinRoots("/tmp/other", ["/tmp/project"])).toBe(false);
        expect(isWithinRoots("/tmp/project/deep/new", ["/tmp/project"])).toBe(true);
    });

    it("names one socket per process under the state root", () => {
        expect(outlineSocketPath(42, "/state")).toBe(path.join("/state", "run", "outline-42.sock"));
    });
});

describe("outline command", () => {
    it("answers a digest from the session's engine", async () => {
        root = makeRoot();
        await serve(root);

        const result = await cli(["digest", "src"], root);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain("auth.ts");
        expect(result.stdout).toContain("Auth");
    });

    it("accepts --flag=value and the explicit files detail", async () => {
        root = makeRoot();
        await serve(root);

        const signatures = await cli(["digest", "src", "--detail=signatures"], root);
        const files = await cli(["digest", "src", "--detail=files"], root);

        expect(signatures.status).toBe(0);
        expect(signatures.stdout).toContain("Auth");
        expect(files.status).toBe(0);
        expect(files.stdout).toContain("detail=files · file map with declaration counts");
        expect(files.stdout).toContain("auth.ts");
    });

    it("accepts multiple positional paths on digest and repeated --path on search", async () => {
        root = makeRoot();
        await serve(root);

        const digest = await cli(["digest", "src", "README.md"], root);
        const search = await cli(["search", "login", "--path", "src", "--path=README.md"], root);

        expect(digest.status).toBe(0);
        expect(digest.stdout).toContain("# digest src, README.md");
        expect(digest.stdout).toContain("auth.ts");
        expect(digest.stdout).toContain("README.md");
        expect(search.status).toBe(0);
        expect(search.stdout).toContain("in src, README.md");
        expect(search.stdout).toContain("auth.ts");
    });

    it("answers search with the phrase as a positional and the path as an option", async () => {
        root = makeRoot();
        await serve(root);

        const result = await cli(["search", "login", "--path", "src"], root);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain("login");
    });

    it("carries continuation through --offset and reports the next call", async () => {
        root = makeRoot();
        await serve(root);

        const first = await cli(["show", "Auth::login", "--limit", "200"], root);

        expect(first.status).toBe(0);
        expect(first.stdout).toContain("· outline show Auth::login --offset 5 --limit 200");

        const offset = Number(/# next:.*--offset (\d+)/.exec(first.stdout)?.[1]);

        expect(Number.isFinite(offset)).toBe(true);

        const second = await cli(
            ["show", "Auth::login", "--limit", "200", "--offset", String(offset)],
            root,
        );

        expect(second.status).toBe(0);
        expect(second.stdout).not.toBe(first.stdout);
    });

    it("prints the whole response for --json", async () => {
        root = makeRoot();
        await serve(root);

        const result = await cli(["deps", "src/auth.ts", "--json"], root);
        const payload = JSON.parse(result.stdout) as {
            ok: boolean;
            text: string;
            details: { action: string; path: string };
        };

        expect(result.status).toBe(0);
        expect(payload.ok).toBe(true);
        expect(payload.details.action).toBe("deps");
        expect(payload.text.length).toBeGreaterThan(0);
    });

    it("applies the action's minimum limit instead of trusting the request", async () => {
        root = makeRoot();
        await serve(root);

        const result = await cli(["digest", "src", "--limit", "1"], root);

        expect(result.status).toBe(0);
        // 200 is the floor a single signature needs; a smaller ask would render a header and nothing else.
        expect(result.stdout.length).toBeGreaterThan(20);
    });

    it("appends the timing line only when asked", async () => {
        root = makeRoot();
        await serve(root);

        const plain = await cli(["digest", "src"], root);
        const timed = await cli(["digest", "src", "--timing"], root);

        expect(plain.stdout).not.toContain("ms");
        expect(timed.stdout).toMatch(/\d+ ms/);
    });

    it("refuses a working directory outside the session's roots", async () => {
        root = makeRoot();
        await serve(root);

        const result = await cli(["digest", "."], os.tmpdir());

        expect(result.status).toBe(1);
        expect(result.stdout).toContain("outside this session's readable roots");
    });

    it("names the missing second path rather than the first", async () => {
        root = makeRoot();
        await serve(root);

        const result = await cli(["digest", "src", "missing-dir"], root);

        expect(result.status).toBe(1);
        expect(result.stdout).toContain("# no such path: missing-dir");
    });

    it("reports an action error on stdout and exits non-zero", async () => {
        root = makeRoot();
        await serve(root);

        const result = await cli(["deps", "src/missing.ts"], root);

        expect(result.status).toBe(1);
        expect(result.stdout).toContain("# no such path");
    });

    it("keeps serving after one request has failed", async () => {
        root = makeRoot();
        await serve(root);

        expect((await cli(["deps", "src/missing.ts"], root)).status).toBe(1);
        expect((await cli(["digest", "src"], root)).status).toBe(0);
    });
});

describe("outline client without an engine", () => {
    it("explains that no session is serving the state root", async () => {
        const empty = fs.mkdtempSync(path.join(os.tmpdir(), "outline-nosession-"));

        try {
            const result = await cli(["digest", "."], empty, {
                PI_CODER_STATE_DIR: empty,
                PI_CODER_OUTLINE_SOCKET: "",
            });

            expect(result.status).toBe(3);
            expect(result.stderr).toContain("no pi session is serving");
        } finally {
            fs.rmSync(empty, { recursive: true, force: true });
        }
    });

    it("explains a socket whose session is gone", async () => {
        const result = await cli(["digest", "."], process.cwd(), {
            PI_CODER_OUTLINE_SOCKET: path.join(os.tmpdir(), "outline-missing.sock"),
        });

        expect(result.status).toBe(3);
        expect(result.stderr).toContain("is not answering");
    });

    it("prints usage without needing an engine", async () => {
        const result = await cli(["--help"], process.cwd(), { PI_CODER_OUTLINE_SOCKET: "" });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain("usage: outline");
        expect(result.stdout).toContain("--json");
    });

    it("rejects an unknown command and a missing symbol before connecting", async () => {
        expect((await cli(["frobnicate"], process.cwd())).status).toBe(2);
        expect((await cli(["show"], process.cwd())).status).toBe(2);
        expect((await cli(["digest", "--nope"], process.cwd())).status).toBe(2);
    });
});
