import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import registerHooks from "./pi-gsd-hooks.js";

type ContentBlock = {
    type: string;
    text?: string;
};

type UserMessage = {
    role: "user";
    content: string | ContentBlock[];
    timestamp: number;
};

type CacheEntry = {
    type: "custom";
    customType: string;
    data?: unknown;
};

type ContextHandler = (
    event: { messages: UserMessage[] },
    ctx: {
        cwd: string;
        ui: { notify: ReturnType<typeof vi.fn> };
        sessionManager: { getBranch: () => CacheEntry[] };
    },
) => Promise<{ messages?: UserMessage[] } | void>;

const phaseWorkflow = [
    "<gsd-arguments>",
    '  <arg name="phase" type="number" />',
    "</gsd-arguments>",
    "Phase: <gsd-paste name=\"phase\" />",
].join("\n");

function createHarness() {
    const entries: CacheEntry[] = [];
    const handlers = new Map<string, unknown>();
    const notify = vi.fn();
    const api = {
        on(event: string, handler: unknown) {
            handlers.set(event, handler);
        },
        appendEntry(customType: string, data?: unknown) {
            entries.push({ type: "custom", customType, data });
        },
        registerCommand() {},
    } as unknown as ExtensionAPI;

    registerHooks(api);

    return {
        context: handlers.get("context") as ContextHandler,
        ctx: {
            cwd: "/tmp/pi-gsd-hook-test",
            ui: { notify },
            sessionManager: { getBranch: () => entries },
        },
        entries,
        notify,
    };
}

describe("WXP context processing", () => {
    it("does not replay a failed workflow and lets a later corrected prompt expand", async () => {
        const { context, ctx, entries, notify } = createHarness();
        const invalid: UserMessage = {
            role: "user",
            content: phaseWorkflow,
            timestamp: 1,
        };
        const valid: UserMessage = {
            role: "user",
            content: `${phaseWorkflow}\n14`,
            timestamp: 2,
        };

        const first = await context({ messages: [{ ...invalid }] }, ctx);
        expect(notify).toHaveBeenCalledTimes(1);
        expect(first?.messages?.[0].content).not.toContain("<gsd-");
        expect(entries).toHaveLength(1);

        const second = await context({ messages: [{ ...invalid }, { ...valid }] }, ctx);
        expect(notify).toHaveBeenCalledTimes(1);
        expect(second?.messages?.[0].content).not.toContain("<gsd-");
        expect(second?.messages?.[1].content).toContain("Phase: 14");
        expect(entries).toHaveLength(2);
    });

    it("reuses a successful workflow result instead of processing it again", async () => {
        const { context, ctx, entries, notify } = createHarness();
        const valid: UserMessage = {
            role: "user",
            content: `${phaseWorkflow}\n14`,
            timestamp: 1,
        };

        const first = await context({ messages: [{ ...valid }] }, ctx);
        const second = await context({ messages: [{ ...valid }] }, ctx);

        expect(notify).not.toHaveBeenCalled();
        expect(second?.messages?.[0].content).toBe(first?.messages?.[0].content);
        expect(entries).toHaveLength(1);
    });

    it("caches text blocks without altering non-text blocks", async () => {
        const { context, ctx, entries, notify } = createHarness();
        const content: ContentBlock[] = [
            { type: "text", text: phaseWorkflow },
            { type: "image" },
        ];
        const invalid = (blocks: ContentBlock[]): UserMessage => ({
            role: "user",
            content: blocks.map((block) => ({ ...block })),
            timestamp: 1,
        });

        const first = await context({ messages: [invalid(content)] }, ctx);
        const second = await context({ messages: [invalid(content)] }, ctx);
        const firstBlocks = first?.messages?.[0].content as ContentBlock[];
        const secondBlocks = second?.messages?.[0].content as ContentBlock[];

        expect(notify).toHaveBeenCalledTimes(1);
        expect(firstBlocks[0].text).not.toContain("<gsd-");
        expect(secondBlocks[0].text).toBe(firstBlocks[0].text);
        expect(secondBlocks[1]).toEqual({ type: "image" });
        expect(entries).toHaveLength(1);
    });
});
