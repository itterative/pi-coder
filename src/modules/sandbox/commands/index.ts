import type { CommandSpec } from "./spec";
import { READER_COMMANDS } from "./readers";
import { DIRECTORY_COMMANDS } from "./directories";
import { PATH_COMMANDS } from "./paths";
import { TEXT_COMMANDS } from "./text";
import { SED_COMMANDS } from "./sed";
import { COMPARISON_COMMANDS } from "./comparison";
import { CHECKSUM_COMMANDS } from "./checksums";
import { ARCHIVE_COMMANDS } from "./archives";
import { VCS_COMMANDS } from "./vcs";
import { SYSTEM_COMMANDS } from "./system";
import { SCRATCHPAD_MUTATOR_COMMANDS } from "./mutators";

export { CommandTag } from "./spec";
export type { CommandSpec, FlagSpec } from "./spec";

/**
 * Registry of commands known to the cwd-confinement heuristic.
 *
 * Only commands that cannot modify files outside of explicitly given paths
 * (or execute other programs) should be listed here. Scratchpad-only mutators
 * are explicitly marked and remain ineligible without an additional root.
 * Unknown commands fall back to the permission system.
 *
 * Growth policy: this table is deliberately finite and is not the answer to every
 * unfamiliar command. A read-only child's allowlist miss already reaches the decision
 * model through the `child` surface, which costs roughly half a second and ~870 input
 * tokens per judged call but keeps no state and needs no maintenance; prefer that for
 * one-off commands. Add an entry here only for a command an agent hits repeatedly,
 * where that per-call cost is worth paying once, in code, for everyone.
 */
export const KNOWN_COMMANDS: Record<string, CommandSpec> = {
    ...READER_COMMANDS,
    ...DIRECTORY_COMMANDS,
    ...PATH_COMMANDS,
    ...TEXT_COMMANDS,
    ...SED_COMMANDS,
    ...COMPARISON_COMMANDS,
    ...CHECKSUM_COMMANDS,
    ...ARCHIVE_COMMANDS,
    ...VCS_COMMANDS,
    ...SYSTEM_COMMANDS,
    ...SCRATCHPAD_MUTATOR_COMMANDS,
    // pi-coder's own command, and the one entry that is deliberately unmodelled: every operand is data, so no
    // flag or subcommand has to be kept in step with the CLI. It is read-only by construction — the client parses
    // argv and prints the engine's answer — and its reads are confined by the *engine*
    // (`tools/code/server.ts`: a request's cwd must be inside the session's roots, and every file is realpath-
    // checked), which is a stricter gate than operand parsing could give: a quoted pattern, or a path outside the
    // cwd, is answered with the engine's own refusal instead of a sandbox block. Redirections, pipelines, command
    // substitution, and chained segments are still classified by the extractor, so `outline … > out` and
    // `outline $(cat /etc/passwd)` stay subject to the ordinary path rules. Do not add a mutating subcommand to
    // the CLI: this entry would allow it.
    outline: { positionals: "ignore" },
};
