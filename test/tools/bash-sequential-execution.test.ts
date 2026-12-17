import { describe, expect, it } from "vitest";

import registerBashToolHook from "../../src/tools/bash/index";
import { createSequentialBashToolDefinition } from "../../src/tools/bash/tool";
import { createPiStub } from "../helpers/pi-stub";

describe("sequential bash tool", () => {
    it("keeps pi's bash definition and marks its execution mode sequential", () => {
        const tool = createSequentialBashToolDefinition();

        expect(tool.name).toBe("bash");
        expect(tool.executionMode).toBe("sequential");
        expect(tool.promptSnippet).toBeTruthy();
        expect(typeof tool.execute).toBe("function");
        expect(typeof tool.renderCall).toBe("function");
    });

    it("is the bash tool the parent extension registers", () => {
        const stub = createPiStub();

        registerBashToolHook(stub.pi);

        const bash = stub.requireTool("bash");
        expect(bash.definition.executionMode).toBe("sequential");
    });
});
