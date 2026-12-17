import { beforeEach, describe, expect, it } from "vitest";

import { failureText } from "../../../src/tools/code/actions";
import { runDigest } from "../../../src/tools/code/digest";
import { MissingPathError } from "../../../src/tools/code/discovery";
import { runFlow } from "../../../src/tools/code/flow";
import { clearCodeCache } from "../../../src/tools/code/load";
import { runSearch } from "../../../src/tools/code/search";
import { runShow } from "../../../src/tools/code/show";
import { runUsages } from "../../../src/tools/code/usages";
import { MemoryCodeSource } from "../../helpers/code-source";

/**
 * A request can name several paths. Discovery merges them once, deduplicating files across overlapping targets,
 * while headers, filters, and continuation hints keep naming every path that shaped the answer.
 */
const FILES: Record<string, string> = {
    "src/a/alpha.ts": [
        "/** Shared helper entry point. */",
        "export function alpha(value: string): string {",
        "    return helper(value);",
        "}",
        "",
    ].join("\n"),
    "src/b/beta.ts": [
        "export function beta(value: string): string {",
        "    return helper(value);",
        "}",
        "",
    ].join("\n"),
    "lib/legacy.ts": [
        "export class Legacy {",
        "    helper(value: string): string {",
        "        return trace(value);",
        "    }",
        "}",
        "",
    ].join("\n"),
};

function source(): MemoryCodeSource {
    return new MemoryCodeSource("/project", FILES);
}

beforeEach(() => {
    clearCodeCache();
});

describe("outline multiple paths", () => {
    it("merges several digest targets under one header", async () => {
        const result = await runDigest(source(), {
            action: "digest",
            paths: ["src/a", "lib"],
        });

        expect(result.text).toContain("# digest src/a, lib · 2 files");
        expect(result.text).toContain("src/a/alpha.ts");
        expect(result.text).toContain("lib/legacy.ts");
        expect(result.text).not.toContain("src/b/beta.ts");
        expect(result.files).toBe(2);
    });

    it("deduplicates overlapping targets", async () => {
        const result = await runDigest(source(), {
            action: "digest",
            paths: ["src", "src/a/alpha.ts"],
        });

        expect(result.files).toBe(2);
        // The file is headed once, even though both targets discovered it.
        expect(result.text.match(/^src\/a\/alpha\.ts \[/gm) ?? []).toHaveLength(1);
    });

    it("names every target in a multi-root directory map", async () => {
        const result = await runDigest(source(), {
            action: "digest",
            paths: ["src", "lib"],
            limit: 300,
        });

        expect(result.text).toContain(
            "# digest src, lib · 3 files · declarations exceed the 300-char limit",
        );
        expect(result.text).toContain("src/  2 files");
        expect(result.text).toContain("lib/  1 file");
        expect(result.text).toContain("a/ 1 b/ 1");
    });

    it("searches across several paths", async () => {
        const result = await runSearch(source(), {
            action: "search",
            paths: ["src/a", "lib"],
            query: "helper",
        });

        expect(result.text).toContain('# search "helper" in src/a, lib');
        expect(result.text).toContain("src/a/alpha.ts");
        expect(result.text).toContain("lib/legacy.ts");
        expect(result.text).toContain("by doc text");
        expect(result.text).not.toContain("src/b/beta.ts");
    });

    it("shows a symbol found in any of several paths", async () => {
        const result = await runShow(source(), {
            action: "show",
            paths: ["src/a", "lib"],
            query: "Legacy::helper",
        });

        expect(result.text).toContain("# show src/a, lib Legacy::helper");
        expect(result.text).toContain("lib/legacy.ts");
        expect(result.text).toContain("return trace(value);");
    });

    it("collects usages across several paths", async () => {
        const result = await runUsages(source(), {
            action: "usages",
            paths: ["src/a", "lib"],
            query: "helper",
        });

        expect(result.text).toContain("src/a/alpha.ts");
        expect(result.text).toContain("lib/legacy.ts");
        expect(result.text).not.toContain("src/b/beta.ts");
        expect(result.matches).toBe(2);
    });

    it("lists call sites across several paths", async () => {
        const result = await runFlow(source(), {
            action: "flow",
            paths: ["src/a", "lib"],
        });

        expect(result.text).toContain("# flow src/a, lib");
        expect(result.text).toContain("src/a/alpha.ts");
        expect(result.text).toContain("lib/legacy.ts");
        expect(result.text).not.toContain("src/b/beta.ts");
    });

    it("refuses within across several paths instead of picking one", async () => {
        const result = await runSearch(source(), {
            action: "search",
            paths: ["src/a", "lib"],
            within: "src/a/alpha.ts",
            query: "helper",
        });

        expect(result.text).toContain("# within takes one path");
    });

    it("names the missing path, not the first one", async () => {
        await expect(
            runDigest(source(), {
                action: "digest",
                paths: ["src", "missing/dir"],
            }),
        ).rejects.toMatchObject({ requested: "missing/dir" });

        expect(
            failureText(
                { action: "digest", paths: ["src", "missing/dir"] },
                new MissingPathError("missing/dir"),
            ),
        ).toContain("# no such path: missing/dir");
    });
});
