import { describe, expect, it } from "vitest";

import type { SandboxConfig } from "../../../src/common/config";
import { resolveContainerEnv, resolveSandboxEnv } from "../../../src/modules/sandbox/env";

const CONFIG = {} as SandboxConfig;

function keys(entries: Array<{ key: string; value: string }>): Map<string, string> {
    return new Map(entries.map(({ key, value }) => [key, value]));
}

/**
 * The `outline` command is discovered through the environment: the socket names the serving engine, and the
 * bin directory names where the command lives. Both describe the session rather than the host, so both cross
 * every sandbox — unlike `PATH`, which the container deliberately takes from its image.
 */
describe("outline environment", () => {
    const env = {
        PATH: "/usr/bin",
        PI_CODER_OUTLINE_SOCKET: "/state/run/outline-1.sock",
        PI_CODER_BIN_DIR: "/checkout/bin",
    };

    it("passes the socket and bin directory through bubblewrap's defaults", () => {
        const resolved = keys(resolveSandboxEnv(CONFIG, env));

        expect(resolved.get("PI_CODER_OUTLINE_SOCKET")).toBe("/state/run/outline-1.sock");
        expect(resolved.get("PI_CODER_BIN_DIR")).toBe("/checkout/bin");
        // A host PATH is right for bubblewrap, which is the host filesystem view.
        expect(resolved.get("PATH")).toBe("/usr/bin");
    });

    it("crosses the container boundary with the PI_ names but not the host PATH", () => {
        const resolved = keys(resolveContainerEnv(CONFIG, env));

        expect(resolved.get("PI_CODER_OUTLINE_SOCKET")).toBe("/state/run/outline-1.sock");
        expect(resolved.get("PI_CODER_BIN_DIR")).toBe("/checkout/bin");
        // The image supplies PATH; a host value would shadow its toolchain.
        expect(resolved.has("PATH")).toBe(false);
    });

    it("says nothing when the session has no endpoint yet", () => {
        const resolved = keys(resolveSandboxEnv(CONFIG, { PATH: "/usr/bin" }));

        expect(resolved.has("PI_CODER_OUTLINE_SOCKET")).toBe(false);
        expect(resolved.has("PI_CODER_BIN_DIR")).toBe(false);
    });
});
