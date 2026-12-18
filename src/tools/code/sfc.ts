import type { GrammarId } from "./tree-sitter";
import type { Declaration, ParsedFile } from "./types";
import { parseTypeScriptFile } from "./typescript";

type ScriptGrammar = "javascript" | "typescript" | "tsx";

/**
 * Single-file components: Svelte, Vue, and Astro.
 *
 * None of these has a tree-sitter grammar in the bundled WASM package, and their template markup is not code this
 * tool maps. What they do carry is embedded JavaScript/TypeScript — `<script>` blocks (including Vue's `<script
 * setup>` and Svelte's module script) and Astro's `---` frontmatter. The scanner finds those ranges, blanks
 * everything else with same-length whitespace so tree-sitter offsets still index the original file, and hands each
 * block to the existing JS/TS visitor. Ranges, signatures, and `show` slices therefore come straight from the
 * original component.
 */
type SfcLanguage = "svelte" | "vue" | "astro";

interface ScriptBlock {
    contentStart: number;
    contentEnd: number;
    lang: string;
    kind: "script" | "frontmatter";
}

interface OpenTag {
    name: string;
    attributes: string;
    selfClosing: boolean;
    end: number;
}

interface ClosedTag {
    start: number;
    end: number;
}

export function isSfcLanguage(language: string): language is SfcLanguage {
    return language === "svelte" || language === "vue" || language === "astro";
}

export async function parseSfcFile(
    source: string,
    filePath: string,
    language: SfcLanguage,
): Promise<ParsedFile> {
    const blocks = scanBlocks(source, language);
    const roots: Declaration[] = [];
    const all: Declaration[] = [];
    let parseErrors = 0;

    for (const block of blocks) {
        const grammar = grammarForBlock(block);

        if (grammar === undefined) {
            continue;
        }

        const parseSource = blankOutside(source, [block]);

        if (parseSource.trim().length === 0) {
            continue;
        }

        const parsed = await parseTypeScriptFile(source, filePath, grammar, {
            parseSource,
            declarationLanguage: language,
            svelteReactive: language === "svelte",
        });

        roots.push(...parsed.roots);
        all.push(...parsed.all);
        parseErrors += parsed.parseErrors;
    }

    return {
        path: filePath,
        language,
        size: Buffer.byteLength(source),
        lineCount: lineCountOf(source),
        parseErrors,
        source,
        roots,
        all,
    };
}

/** The parse-only buffer for `usages` and `flow`: every embedded script kept at its original offset. */
export function preprocessSfc(source: string, language: SfcLanguage): string {
    const blocks = scanBlocks(source, language).filter(
        (block) => grammarForBlock(block) !== undefined,
    );

    return blankOutside(source, blocks);
}

/** The grammar that parses every script block in one buffer; TypeScript covers plain JS scripts too. */
export function grammarForSfc(source: string, language: SfcLanguage): GrammarId | undefined {
    const grammars = scanBlocks(source, language)
        .map(grammarForBlock)
        .filter((grammar): grammar is ScriptGrammar => grammar !== undefined);

    if (grammars.includes("tsx")) {
        return "tsx";
    }

    if (grammars.includes("typescript")) {
        return "typescript";
    }

    return grammars.includes("javascript") ? "javascript" : undefined;
}

function grammarForBlock(block: ScriptBlock): ScriptGrammar | undefined {
    const lang = block.lang.trim().toLowerCase();

    if (lang === "tsx") {
        return "tsx";
    }

    if (lang === "ts" || lang === "typescript") {
        return "typescript";
    }

    if (lang === "js" || lang === "javascript" || lang === "jsx") {
        return "javascript";
    }

    if (lang.length > 0) {
        return undefined;
    }

    return block.kind === "frontmatter" ? "typescript" : "javascript";
}

function scanBlocks(source: string, language: SfcLanguage): ScriptBlock[] {
    const blocks: ScriptBlock[] = [];
    let from = 0;

    if (language === "astro") {
        const frontmatter = astroFrontmatter(source);

        if (frontmatter !== null) {
            blocks.push({
                contentStart: frontmatter.contentStart,
                contentEnd: frontmatter.contentEnd,
                lang: "ts",
                kind: "frontmatter",
            });
            from = frontmatter.end;
        }
    }

    if (language === "vue") {
        blocks.push(...scanVueScripts(source));
    } else {
        blocks.push(...scanScriptTags(source, from));
    }

    return blocks.toSorted((left, right) => left.contentStart - right.contentStart);
}

/** Scan every `<script>` outside HTML comments, skipping `<style>` bodies so CSS cannot look like markup. */
function scanScriptTags(source: string, from: number): ScriptBlock[] {
    const blocks: ScriptBlock[] = [];
    let index = from;

    while (index < source.length) {
        const opening = source.indexOf("<", index);

        if (opening < 0) {
            break;
        }

        if (source.startsWith("<!--", opening)) {
            index = skipComment(source, opening);

            continue;
        }

        if (source.startsWith("</", opening)) {
            const end = source.indexOf(">", opening + 2);

            index = end < 0 ? source.length : end + 1;

            continue;
        }

        const tag = parseOpenTag(source, opening);

        if (tag === null) {
            index = opening + 1;

            continue;
        }

        const name = tag.name.toLowerCase();

        if (name === "script") {
            if (tag.selfClosing) {
                index = tag.end;

                continue;
            }

            const close = findClosingTag(source, "script", tag.end);

            if (close === null) {
                break;
            }

            blocks.push(scriptBlock(source, tag, close));
            index = close.end;

            continue;
        }

        if (name === "style") {
            if (tag.selfClosing) {
                index = tag.end;

                continue;
            }

            const close = findClosingTag(source, "style", tag.end);

            index = close === null ? source.length : close.end;

            continue;
        }

        index = tag.end;
    }

    return blocks;
}

/** Vue blocks are top-level `<template>`, `<script>`, `<style>`, and custom blocks; template content is skipped. */
function scanVueScripts(source: string): ScriptBlock[] {
    const blocks: ScriptBlock[] = [];
    let index = 0;

    while (index < source.length) {
        const opening = source.indexOf("<", index);

        if (opening < 0) {
            break;
        }

        if (source.startsWith("<!--", opening)) {
            index = skipComment(source, opening);

            continue;
        }

        if (source.startsWith("</", opening)) {
            const end = source.indexOf(">", opening + 2);

            index = end < 0 ? source.length : end + 1;

            continue;
        }

        const tag = parseOpenTag(source, opening);

        if (tag === null) {
            index = opening + 1;

            continue;
        }

        const name = tag.name.toLowerCase();

        if (name === "script") {
            if (tag.selfClosing) {
                index = tag.end;

                continue;
            }

            const close = findClosingTag(source, "script", tag.end);

            if (close === null) {
                break;
            }

            blocks.push(scriptBlock(source, tag, close));
            index = close.end;

            continue;
        }

        if (tag.selfClosing) {
            index = tag.end;

            continue;
        }

        if (name === "style") {
            const close = findClosingTag(source, "style", tag.end);

            index = close === null ? source.length : close.end;

            continue;
        }

        // Skip `<template>` and custom blocks whole. Nested `<template>` tags count as depth, so the top-level
        // template ends at its own closing tag, not at the first slot template inside it.
        const close = findMatchedClose(source, name, tag.end);

        if (close === null) {
            index = tag.end;

            continue;
        }

        index = close.end;
    }

    return blocks;
}

function scriptBlock(source: string, tag: OpenTag, close: ClosedTag): ScriptBlock {
    return {
        contentStart: tag.end,
        contentEnd: close.start,
        lang: attributeValue(tag.attributes, "lang"),
        kind: "script",
    };
}

function astroFrontmatter(
    source: string,
): { contentStart: number; contentEnd: number; end: number } | null {
    const start = source.charCodeAt(0) === 0xfeff ? 1 : 0;
    const firstBreak = source.indexOf("\n", start);
    const firstLine = (firstBreak < 0 ? source.slice(start) : source.slice(start, firstBreak))
        .replace(/\r$/, "")
        .trim();

    if (firstBreak < 0 || firstLine !== "---") {
        return null;
    }

    let lineStart = firstBreak + 1;

    while (lineStart <= source.length) {
        const lineBreak = source.indexOf("\n", lineStart);
        const lineEnd = lineBreak < 0 ? source.length : lineBreak;
        const line = source.slice(lineStart, lineEnd).replace(/\r$/, "").trim();

        if (line === "---") {
            return {
                contentStart: firstBreak + 1,
                contentEnd: lineStart,
                end: lineBreak < 0 ? source.length : lineBreak + 1,
            };
        }

        if (lineBreak < 0) {
            break;
        }

        lineStart = lineBreak + 1;
    }

    return null;
}

function skipComment(source: string, start: number): number {
    const end = source.indexOf("-->", start + 4);

    return end < 0 ? source.length : end + 3;
}

function parseOpenTag(source: string, start: number): OpenTag | null {
    const match = /^<([A-Za-z][\w:-]*)/.exec(source.slice(start));

    if (match === null) {
        return null;
    }

    const name = match[1] ?? "";
    const attributeStart = start + match[0].length;
    let index = attributeStart;
    let quote: string | undefined;

    while (index < source.length) {
        const character = source[index];

        if (quote !== undefined) {
            if (character === quote) {
                quote = undefined;
            }

            index += 1;

            continue;
        }

        if (character === '"' || character === "'") {
            quote = character;
            index += 1;

            continue;
        }

        if (character === ">") {
            const attributes = source.slice(attributeStart, index);

            return {
                name,
                attributes,
                selfClosing: /\/\s*$/.test(attributes),
                end: index + 1,
            };
        }

        index += 1;
    }

    return null;
}

function attributeValue(attributes: string, name: string): string {
    const pattern = new RegExp(
        `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>]+))`,
        "i",
    );
    const match = pattern.exec(attributes);

    if (match === null) {
        return "";
    }

    return match[1] ?? match[2] ?? match[3] ?? "";
}

function findClosingTag(source: string, tag: string, from: number): ClosedTag | null {
    const pattern = new RegExp(`</\\s*${tag}\\s*>`, "gi");

    pattern.lastIndex = from;

    const match = pattern.exec(source);

    return match === null ? null : { start: match.index, end: match.index + match[0].length };
}

function findMatchedClose(source: string, tag: string, from: number): ClosedTag | null {
    let depth = 1;
    let index = from;

    while (index < source.length) {
        const opening = source.indexOf("<", index);

        if (opening < 0) {
            return null;
        }

        if (source.startsWith("<!--", opening)) {
            index = skipComment(source, opening);

            continue;
        }

        if (source.startsWith("</", opening)) {
            const match = /^<\/\s*([A-Za-z][\w:-]*)\s*>/.exec(source.slice(opening));

            if (match === null) {
                index = opening + 2;

                continue;
            }

            if ((match[1] ?? "").toLowerCase() === tag) {
                depth -= 1;

                if (depth === 0) {
                    return { start: opening, end: opening + match[0].length };
                }
            }

            index = opening + match[0].length;

            continue;
        }

        const open = parseOpenTag(source, opening);

        if (open === null) {
            index = opening + 1;

            continue;
        }

        if (open.name.toLowerCase() === tag && !open.selfClosing) {
            depth += 1;
        }

        index = open.end;
    }

    return null;
}

/** Replace everything outside the kept ranges with spaces, preserving length and newlines. */
function blankOutside(source: string, ranges: readonly ScriptBlock[]): string {
    const ordered = ranges.toSorted((left, right) => left.contentStart - right.contentStart);
    let result = "";
    let cursor = 0;

    for (const range of ordered) {
        if (range.contentStart < cursor) {
            continue;
        }

        result += blank(source.slice(cursor, range.contentStart));
        result += source.slice(range.contentStart, range.contentEnd);
        cursor = range.contentEnd;
    }

    return result + blank(source.slice(cursor));
}

function blank(text: string): string {
    return text.replace(/[^\n]/g, " ");
}

function lineCountOf(source: string): number {
    let count = 1;

    for (const character of source) {
        if (character === "\n") {
            count += 1;
        }
    }

    return count;
}
