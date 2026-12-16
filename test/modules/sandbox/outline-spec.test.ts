import { describe, expect, it } from "vitest";

import { getCwdConfinementPermission, Heuristic } from "../../../src/modules/sandbox/heuristics";

const CWD = "/project";

function permission(command: string): Heuristic {
    return getCwdConfinementPermission(command, { cwd: CWD, config: {} });
}

/**
 * `outline` is the one registry entry whose operands are deliberately unmodelled: every argument is data, so
 * nothing has to be kept in step with the CLI's flags. It is read-only by construction and the engine confines
 * its own reads (`tools/code/server.ts`), which is stricter than operand parsing could be — so the sandbox
 * allows the invocation and lets the engine answer "outside this session's readable roots" for anything that
 * escapes. What the extractor still owns is everything around the command: redirections, substitutions, pipes,
 * and chained segments.
 */
describe("outline command confinement", () => {
    it("allows every ordinary invocation, including help and flags it does not model", () => {
        expect(permission("outline")).toBe(Heuristic.SAFE_READONLY);
        expect(permission("outline help")).toBe(Heuristic.SAFE_READONLY);
        expect(permission("outline --help")).toBe(Heuristic.SAFE_READONLY);
        expect(permission("outline -h")).toBe(Heuristic.SAFE_READONLY);
        expect(permission("outline digest src")).toBe(Heuristic.SAFE_READONLY);
        expect(permission("outline --json digest .")).toBe(Heuristic.SAFE_READONLY);
        expect(permission("outline digest . --timing")).toBe(Heuristic.SAFE_READONLY);
        expect(permission("outline search 'peer table' --path src")).toBe(Heuristic.SAFE_READONLY);
        expect(permission("outline show Socket::connect --detail signatures")).toBe(
            Heuristic.SAFE_READONLY,
        );
        expect(permission("outline usages Socket::connect --kind call")).toBe(
            Heuristic.SAFE_READONLY,
        );
        expect(permission("outline deps src/x.ts")).toBe(Heuristic.SAFE_READONLY);
        expect(permission("outline flow src/x.ts")).toBe(Heuristic.SAFE_READONLY);
    });

    it("does not make flags or subcommands a maintained surface", () => {
        // A flag the CLI grows later must not need a registry edit to keep the command usable.
        expect(permission("outline digest . --frobnicate")).toBe(Heuristic.SAFE_READONLY);
        expect(permission("outline frobnicate .")).toBe(Heuristic.SAFE_READONLY);
        // A pattern is data here: the engine bounds what it may match.
        expect(permission("outline digest 'src/**/*.ts'")).toBe(Heuristic.SAFE_READONLY);
    });

    it("leaves an escaping path to the engine, which refuses it with its own words", () => {
        // The sandbox allows the invocation; the engine refuses the read. That is the intended split: one gate
        // that knows the session's roots, instead of two that can disagree about a glob or a colon.
        expect(permission("outline digest /etc")).toBe(Heuristic.SAFE_READONLY);
        expect(permission("outline search peer --path /etc")).toBe(Heuristic.SAFE_READONLY);
    });

    it("still classifies what surrounds the command, not just its argv", () => {
        // A write prepared by the shell is a write, whatever the command would have done with stdout.
        expect(permission("outline digest src > /tmp/out")).not.toBe(Heuristic.SAFE_READONLY);
        expect(permission("outline digest src >> /etc/motd")).not.toBe(Heuristic.SAFE_READONLY);
        // A substitution is another command, judged on its own operands.
        expect(permission("outline digest $(cat /etc/passwd)")).not.toBe(Heuristic.SAFE_READONLY);
        // And a chain is only as safe as its weakest segment.
        expect(permission("outline digest src && cat /etc/passwd")).not.toBe(
            Heuristic.SAFE_READONLY,
        );
        expect(permission("outline digest src | tee /tmp/out")).not.toBe(Heuristic.SAFE_READONLY);
    });
});
