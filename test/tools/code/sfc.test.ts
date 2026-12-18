import { beforeEach, describe, expect, it } from "vitest";

import { runDeps } from "../../../src/tools/code/deps";
import { runDigest } from "../../../src/tools/code/digest";
import { runFlow } from "../../../src/tools/code/flow";
import { clearCodeCache } from "../../../src/tools/code/load";
import { parseCodeFile } from "../../../src/tools/code/parse";
import { runSearch } from "../../../src/tools/code/search";
import { runShow } from "../../../src/tools/code/show";
import { runUsages } from "../../../src/tools/code/usages";
import { MemoryCodeSource } from "../../helpers/code-source";

const SVELTE = `<script context="module" lang="ts">
export const prerender = true;
</script>

<script lang="ts">
// Counter demo.
export let name: string = "world";
let count = $state(0);
$: doubled = count * 2;
function greet(who: string): string {
    return \`hi \${who}\`;
}
const handler = () => {
    count += 1;
    return greet(name);
};
</script>

<div class="card">
    <h1>{name} {doubled}</h1>
    <button on:click={handler}>{greet(name)}</button>
</div>

<style>
.card {
    color: red;
}
</style>
`;

const VUE = `<template>
    <div>
        <template v-if="count > 0">
            <MyButton @click="increment">{{ count }}</MyButton>
        </template>
    </div>
</template>

<script setup lang="ts">
import { ref } from "vue";
import MyButton from "./MyButton.vue";

const count = ref(0);

function increment() {
    count.value += 1;
    return count.value;
}
</script>

<style scoped>
div {
    color: blue;
}
</style>
`;

const ASTRO = `---
// Page frontmatter.
import Layout from "./Layout.astro";
const title: string = "Home";
function greet(name: string) {
    return \`Hello \${name}\`;
}
---
<Layout title={title}>
    <h1>{greet("world")}</h1>
    <script>
        const el = document.querySelector("h1");
    </script>
</Layout>
`;

const FILES: Record<string, string> = {
    "src/Child.svelte": `<script lang="ts">
export let label: string;
</script>
<span>{label}</span>
`,
    "src/Card.svelte": SVELTE,
    "src/MyButton.vue": VUE,
    "src/Page.astro": ASTRO,
    "src/App.svelte": `<script lang="ts">
import Card from "./Card.svelte";
</script>
<Card />
`,
};

function source(): MemoryCodeSource {
    return new MemoryCodeSource("/project", FILES);
}

beforeEach(() => {
    clearCodeCache();
});

describe("Svelte single-file components", () => {
    it("extracts module and instance scripts at their original lines, including reactive assignments", async () => {
        const parsed = await parseCodeFile(SVELTE, "/project/src/Card.svelte", "svelte");
        const names = parsed.all.map((declaration) => declaration.qualifiedName);

        expect(parsed.language).toBe("svelte");
        expect(parsed.parseErrors).toBe(0);
        expect(names).toEqual(["prerender", "name", "count", "doubled", "greet", "handler"]);
        expect(parsed.all.find((item) => item.qualifiedName === "doubled")?.kind).toBe("variable");
        expect(parsed.all.find((item) => item.qualifiedName === "doubled")?.signature).toContain(
            "$: doubled",
        );
        expect(parsed.all.find((item) => item.qualifiedName === "name")?.range.startLine).toBe(7);
        expect(parsed.all.find((item) => item.qualifiedName === "handler")?.range.startLine).toBe(
            13,
        );
        expect(parsed.all.find((item) => item.qualifiedName === "greet")?.signature).toContain(
            "who: string",
        );
    });

    it("digests, searches, shows, and traces usages in a Svelte file", async () => {
        const digest = await runDigest(source(), {
            action: "digest",
            path: "src/Card.svelte",
        });
        const searched = await runSearch(source(), {
            action: "search",
            path: "src/Card.svelte",
            query: "doubled",
        });
        const shown = await runShow(source(), {
            action: "show",
            path: "src/Card.svelte",
            query: "greet",
        });
        const usages = await runUsages(source(), {
            action: "usages",
            path: "src/Card.svelte",
            query: "greet",
        });
        const flow = await runFlow(source(), {
            action: "flow",
            path: "src/Card.svelte",
        });

        expect(digest.text).toContain("# digest src/Card.svelte");
        expect(digest.text).toContain("svelte");
        expect(digest.text).toContain("$: doubled = count * 2");
        expect(searched.text).toContain("variable  doubled");
        expect(shown.text).toContain("return `hi ${who}`;");
        expect(usages.text).toContain("[def]");
        expect(usages.text).toContain("[call]");
        expect(flow.text).toContain("greet");
        expect(digest.parseErrors).toBe(0);
    });

    it("resolves imports and dependents across .svelte files", async () => {
        const imports = await runDeps(source(), {
            action: "deps",
            path: "src/App.svelte",
        });
        const dependents = await runDeps(source(), {
            action: "deps",
            path: "src/Card.svelte",
        });

        expect(imports.text).toContain("imports");
        expect(imports.text).toMatch(/local\s+\.\/Card\.svelte\s+:2\s+→\s+src\/Card\.svelte/);
        expect(dependents.text).toContain("src/App.svelte  :2");
    });
});

describe("Vue single-file components", () => {
    it("skips template markup and extracts script setup declarations", async () => {
        const parsed = await parseCodeFile(VUE, "/project/src/MyButton.vue", "vue");
        const names = parsed.all.map((declaration) => declaration.qualifiedName);

        expect(parsed.language).toBe("vue");
        expect(parsed.parseErrors).toBe(0);
        expect(names).toEqual(["count", "increment"]);
        expect(parsed.all.find((item) => item.qualifiedName === "count")?.range.startLine).toBe(13);
        expect(parsed.all.find((item) => item.qualifiedName === "increment")?.range.endLine).toBe(
            18,
        );
    });

    it("digests, shows, and traces usages in a Vue file", async () => {
        const digest = await runDigest(source(), {
            action: "digest",
            path: "src/MyButton.vue",
        });
        const shown = await runShow(source(), {
            action: "show",
            path: "src/MyButton.vue",
            query: "increment",
        });
        const flow = await runFlow(source(), {
            action: "flow",
            path: "src/MyButton.vue",
        });

        expect(digest.text).toContain("vue");
        expect(digest.text).toContain("const count = ref(0)");
        expect(digest.text).not.toContain("MyButton @click");
        expect(shown.text).toContain("count.value += 1;");
        expect(flow.text).toContain("ref");
    });
});

describe("Astro components", () => {
    it("extracts frontmatter and client script declarations", async () => {
        const parsed = await parseCodeFile(ASTRO, "/project/src/Page.astro", "astro");
        const names = parsed.all.map((declaration) => declaration.qualifiedName);

        expect(parsed.language).toBe("astro");
        expect(parsed.parseErrors).toBe(0);
        expect(names).toEqual(["title", "greet", "el"]);
        expect(parsed.all.find((item) => item.qualifiedName === "title")?.range.startLine).toBe(4);
        expect(parsed.all.find((item) => item.qualifiedName === "el")?.range.startLine).toBe(12);
    });
});

describe("single-file component edge cases", () => {
    it("keeps a component with no script supported and empty", async () => {
        const result = await runDigest(
            new MemoryCodeSource("/project", { "src/Icon.svelte": "<svg></svg>\n" }),
            { action: "digest", path: "src/Icon.svelte" },
        );

        expect(result.text).not.toContain("unsupported file");
        expect(result.parseErrors).toBe(0);
    });

    it("ignores script blocks in an unsupported embedded language", async () => {
        const parsed = await parseCodeFile(
            `<script lang="coffee">\nsquare = (x) -> x * x\n</script>\n`,
            "/project/src/Odd.svelte",
            "svelte",
        );

        expect(parsed.parseErrors).toBe(0);
        expect(parsed.all).toEqual([]);
    });
});
