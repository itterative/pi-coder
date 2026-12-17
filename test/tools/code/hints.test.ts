import { describe, expect, it } from "vitest";

import { resumeCall } from "../../../src/tools/code/format";
import { outlineCommand, quote } from "../../../src/tools/code/hints";

/**
 * The continuation hint is the one string an agent copies back, so its shape is a contract: the command
 * name, the action as a subcommand, the target as a positional, and every parameter that shaped the page.
 * A hint that reads like a tool call is not runnable in a shell, and one that drops a filter answers a
 * different question than the page it continues.
 */
describe("outline command hints", () => {
    it("renders the action as a subcommand and the path as a positional", () => {
        expect(outlineCommand({ action: "digest", path: "src/auth" })).toBe(
            "outline digest src/auth",
        );
        expect(outlineCommand({ action: "flow", path: "src/auth/socket.ts" })).toBe(
            "outline flow src/auth/socket.ts",
        );
        expect(outlineCommand({ action: "deps", path: "src/index.ts" })).toBe(
            "outline deps src/index.ts",
        );
    });

    it("moves the query and the selectors to the positional slot", () => {
        expect(outlineCommand({ action: "search", query: "peer table" })).toBe(
            "outline search 'peer table'",
        );
        expect(outlineCommand({ action: "show", query: "Auth::login" })).toBe(
            "outline show Auth::login",
        );
        expect(
            outlineCommand({ action: "usages", query: "Auth::login, Socket", kind: "call" }),
        ).toBe("outline usages 'Auth::login, Socket' --kind call");
    });

    it("names the filesystem target of a query action as an option", () => {
        expect(outlineCommand({ action: "search", query: "peer", path: "src" })).toBe(
            "outline search peer --path src",
        );
        expect(outlineCommand({ action: "show", query: "Auth::login", path: "src/a.ts" })).toBe(
            "outline show Auth::login --path src/a.ts",
        );
        expect(outlineCommand({ action: "flow", path: "src/a.ts", query: "Auth" })).toBe(
            "outline flow src/a.ts --query Auth",
        );
    });

    it("keeps every filter that shaped the page, in one order", () => {
        expect(
            outlineCommand({
                action: "search",
                query: "peer",
                path: "src",
                detail: "full",
                kind: "function",
                within: "dependents:src/x.ts",
                offset: 40,
                limit: 2000,
            }),
        ).toBe(
            "outline search peer --path src --detail full --kind function --within dependents:src/x.ts --offset 40 --limit 2000",
        );
    });

    it("omits a zero offset, which is where the first page starts", () => {
        expect(outlineCommand({ action: "digest", path: "src", offset: 0 })).toBe(
            "outline digest src",
        );
    });

    it("renders multiple paths in the same spelling the CLI accepts", () => {
        expect(outlineCommand({ action: "digest", paths: ["src/a", "src/b"] })).toBe(
            "outline digest src/a src/b",
        );
        expect(outlineCommand({ action: "search", query: "peer", paths: ["src/a", "src/b"] })).toBe(
            "outline search peer --path src/a --path src/b",
        );
        expect(outlineCommand({ action: "flow", paths: ["src/a", "src/b"], query: "Auth" })).toBe(
            "outline flow src/a src/b --query Auth",
        );
    });

    it("quotes what the shell would otherwise change", () => {
        expect(quote("src/a.ts")).toBe("src/a.ts");
        expect(quote("peer table")).toBe("'peer table'");
        expect(quote("src/*.ts")).toBe("'src/*.ts'");
        expect(quote("it's")).toBe("'it'\\''s'");
        expect(quote("")).toBe("''");
    });

    it("is what the engine's own continuation line carries", () => {
        expect(
            resumeCall({ action: "show", path: "src/a.ts", query: "Auth::login", limit: 400 }, 9),
        ).toBe("outline show Auth::login --path src/a.ts --offset 9 --limit 400");
    });
});
