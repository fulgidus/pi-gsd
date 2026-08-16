/**
 * pi-gsd-hooks.ts - pi-gsd Extension
 * pi-gsd-extension-version: 1.6.2
 *
 * Pi lifecycle extension for the Get Shit Done (GSD) workflow framework.
 * Provides three non-blocking hooks:
 *
 *   session_start  → background GSD update check (24 h cache)
 *   tool_call      → workflow guard advisory (write/edit outside GSD context)
 *   tool_result    → context usage monitor with debounced warnings
 *
 * Non-blocking guarantee: all failures are silent; hook errors never prevent
 * tool execution or session startup.
 *
 * Auto-discovered by pi from .pi/extensions/ (no settings.json entry required).
 * Source: https://github.com/fulgidus/pi-gsd
 */

import { execSync } from "node:child_process";
import {
    copyFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { ContextUsage, ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { processWxpTrustedContent, WxpProcessingError, readWorkflowVersionTag } from "./wxp/index.js";
import { DEFAULT_SHELL_ALLOWLIST } from "./wxp/security.js";
import type { WxpSecurityConfig } from "./schemas/wxp.zod.js";

/**
 * Ensures .pi/gsd/ in the project is a symlink to the harness files
 * inside the pi-gsd package. Creates the symlink on first run; skips
 * if already present. Never overwrites a real directory (user may have
 * customised it).
 */

/**
 * Copy-on-first-run harness distribution (HRN-01, HRN-03).
 * - Detects symlinks and replaces with real file copies.
 * - Copies missing files; never overwrites existing real files.
 * - Silent on any failure (non-blocking).
 */
function copyHarness(
    src: string,
    dest: string,
): { symlinksReplaced: number; filesCopied: number } {
    let symlinksReplaced = 0;
    let filesCopied = 0;

    // If top-level dest is a symlink (old design), nuke it and start fresh
    try {
        if (existsSync(dest) && lstatSync(dest).isSymbolicLink()) {
            const { unlinkSync } = require("node:fs") as typeof import("node:fs");
            unlinkSync(dest);
            symlinksReplaced++;
        }
    } catch { /* ignore */ }

    const walk = (srcDir: string, destDir: string): void => {
        mkdirSync(destDir, { recursive: true });
        const entries = readdirSync(srcDir, { withFileTypes: true });
        for (const entry of entries) {
            const srcPath = join(srcDir, entry.name);
            const destPath = join(destDir, entry.name);
            if (entry.isDirectory()) {
                walk(srcPath, destPath);
                continue;
            }
            if (existsSync(destPath)) {
                try {
                    const st = lstatSync(destPath);
                    if (st.isSymbolicLink()) {
                        // Replace symlink with real copy (HRN-03)
                        try {
                            // unlinkSync removes the symlink without following it
                            const { unlinkSync } = require("node:fs") as typeof import("node:fs");
                            unlinkSync(destPath);
                        } catch { /* ignore */ }
                        copyFileSync(srcPath, destPath);
                        symlinksReplaced++;
                    }
                    // Real file exists → skip (HRN-01: never overwrite)
                } catch { /* ignore */ }
                continue;
            }
            try {
                copyFileSync(srcPath, destPath);
                filesCopied++;
            } catch { /* ignore */ }
        }
    };

    walk(src, dest);
    return { symlinksReplaced, filesCopied };
}

/**
 * Extract the raw arguments string from a message that was produced by pi template expansion.
 * Pi replaces $ARGUMENTS in prompt templates with the user's typed text.
 * After <gsd-include> resolution, $ARGUMENTS text appears as trailing plain text
 * at the end of the message - everything after the last WXP/include tag block.
 *
 * Example message after pi expansion + include resolution:
 *   [workflow content with <gsd-execute> blocks...]
 *   16 --auto
 *
 * Returns: "16 --auto"
 */
function extractRawArguments(content: string): string {
    // Find the last XML tag (closing OR self-closing) position
    const lastTagEnd = (() => {
        // Matches </tag> AND <tag ... /> (self-closing)
        const tagPattern = /<(?:\/[a-zA-Z0-9_:-]+|[a-zA-Z0-9_:-]+[^>]*\/)\s*>/g;
        let lastEnd = 0;
        let m: RegExpExecArray | null;
        while ((m = tagPattern.exec(content)) !== null) {
            lastEnd = m.index + m[0].length;
        }
        return lastEnd;
    })();

    const trailing = content.slice(lastTagEnd).trim();
    if (trailing.length === 0 || trailing.length > 500 || trailing.includes("\n\n\n")) {
        return "";
    }
    return trailing;
}

const WXP_MESSAGE_CACHE_TYPE = "pi-gsd-wxp-message";

type WxpTextBlock = {
    index: number;
    text: string;
};

type WxpMessageCache =
    | { timestamp: number; kind: "string"; content: string }
    | { timestamp: number; kind: "blocks"; blocks: WxpTextBlock[] };

function isWxpTextBlock(value: unknown): value is WxpTextBlock {
    if (!value || typeof value !== "object") return false;
    const block = value as Record<string, unknown>;
    return typeof block.index === "number" && typeof block.text === "string";
}

function isWxpMessageCache(value: unknown): value is WxpMessageCache {
    if (!value || typeof value !== "object") return false;
    const cache = value as Record<string, unknown>;
    if (typeof cache.timestamp !== "number") return false;
    if (cache.kind === "string") return typeof cache.content === "string";
    return cache.kind === "blocks"
        && Array.isArray(cache.blocks)
        && cache.blocks.every(isWxpTextBlock);
}

function wxpFailureFallback(): string {
    return "> ⚠️ **GSD workflow error:** The workflow was not expanded. Correct the command and submit it again.";
}

export default function (pi: ExtensionAPI) {
    /** Resolve a single <gsd-include> match: file lookup + selector extraction. */
    function resolveGsdInclude(
        match: RegExpMatchArray,
        cwd: string,
        pkgHarness: string,
        errors: string[],
    ): string | null {
        const filePath = match[1];
        const selectExpr = match[2] ?? "";

        // ── Resolve file path ───────────────────────────────────────
        const subPath = filePath.replace(/^\.pi\/gsd\//, "");
        const candidates = [
            join(cwd, filePath),
            ...(filePath.startsWith(".pi/gsd/") && pkgHarness
                ? [join(pkgHarness, subPath)]
                : []),
        ];

        let raw: string | null = null;
        for (const c of candidates) {
            try {
                if (existsSync(c)) {
                    raw = readFileSync(c, "utf8");
                    break;
                }
            } catch {
                /* try next */
            }
        }
        if (raw === null) {
            // Return an inline error marker so the LLM can respond and explain,
            // instead of silently blocking the whole turn.
            return `\n> ⚠️ **GSD include error:** workflow \`${filePath}\` not found.\n> Run \`/gsd-health\` to diagnose, or reinstall with \`npm install pi-gsd\`.\n`;
        }

        // ── Apply selector ─────────────────────────────────────────
        let result = raw;
        if (!selectExpr) return result;

        const parts = selectExpr.split("|");
        if (parts.length > 2) {
            errors.push("Invalid selector (max 2 segments): " + selectExpr);
            return null;
        }
        if (parts.length > 1 && parts.some((p) => p.trim().startsWith("lines:"))) {
            errors.push("lines: cannot be chained - use it alone: " + selectExpr);
            return null;
        }

        for (const part of parts) {
            const p = part.trim();

            if (p.startsWith("tag:")) {
                const tagName = p.slice(4);
                const tagRe = new RegExp("<" + tagName + ">([\\s\\S]*?)</" + tagName + ">", "i");
                const tagMatch = result.match(tagRe);
                if (!tagMatch) {
                    errors.push("Tag <" + tagName + "> not found in " + filePath);
                    return null;
                }
                result = tagMatch[1].trim();
            } else if (p.startsWith("heading:")) {
                const headingText = p.slice(8);
                const escaped = headingText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                const headingRe = new RegExp("(^|\\n)(#{1,6})\\s+" + escaped + "\\s*\\n");
                const hMatch = result.match(headingRe);
                if (!hMatch) {
                    errors.push('Heading "' + headingText + '" not found in ' + filePath);
                    return null;
                }
                const level = hMatch[2].length;
                const startIdx = (hMatch.index ?? 0) + hMatch[0].length;
                const nextHeading = result.slice(startIdx).search(new RegExp("\\n#{1," + level + "}\\s"));
                result =
                    nextHeading === -1
                        ? result.slice(startIdx).trim()
                        : result.slice(startIdx, startIdx + nextHeading).trim();
            } else if (p.startsWith("lines:")) {
                const rangeMatch = p.match(/^lines:(\d+)-(\d+)$/);
                if (!rangeMatch) {
                    errors.push("Invalid lines selector: " + p);
                    return null;
                }
                const start = parseInt(rangeMatch[1], 10) - 1;
                const end = parseInt(rangeMatch[2], 10);
                result = result.split("\n").slice(start, end).join("\n");
            } else {
                errors.push("Unknown selector: " + p);
                return null;
            }
        }

        return result;
    }

    // ── context: one-shot WXP processing ─────────────────────────────────────────
    // Context messages are cloned for every provider call, so cache each transformed
    // user message in the append-only session before a later call can replay it.
    pi.on("context", async (event, ctx) => {
        const includePattern = /<gsd-include\s+path="([^"]+)"(?:\s+select="([^"]*)")?\s*\/>/g;
        const extFile = typeof __filename !== "undefined" ? __filename : "";
        const pkgHarness = extFile ? join(dirname(extFile), "..", "gsd") : "";
        const pkgRoot = join(dirname(extFile), "..");
        const cachedMessages = new Map<number, WxpMessageCache>();

        for (const entry of ctx.sessionManager.getBranch()) {
            if (
                entry.type === "custom"
                && entry.customType === WXP_MESSAGE_CACHE_TYPE
                && isWxpMessageCache(entry.data)
            ) {
                cachedMessages.set(entry.data.timestamp, entry.data);
            }
        }

        type SettingsFile = {
            shellAllowlist?: string[];
            shellBanlist?: string[];
            trustedPaths?: Array<{ position: "project" | "pkg" | "absolute"; path: string }>;
            untrustedPaths?: Array<{ position: "project" | "pkg" | "absolute"; path: string }>;
            shellTimeoutMs?: number;
        };
        const loadSettings = (settingsPath: string): SettingsFile => {
            try {
                if (existsSync(settingsPath)) {
                    return JSON.parse(readFileSync(settingsPath, "utf8")) as SettingsFile;
                }
            } catch { /* ignore */ }
            return {};
        };
        const globalSettings = loadSettings(join(homedir(), ".gsd", "pi-gsd-settings.json"));
        const projectSettings = loadSettings(join(ctx.cwd, ".pi", "gsd", "pi-gsd-settings.json"));
        const wxpSecurity: WxpSecurityConfig = {
            trustedPaths: [
                ...(globalSettings.trustedPaths ?? []),
                ...(projectSettings.trustedPaths ?? []),
                { position: "pkg", path: "gsd" },
                { position: "project", path: ".pi/gsd" },
            ],
            untrustedPaths: [
                ...(globalSettings.untrustedPaths ?? []),
                ...(projectSettings.untrustedPaths ?? []),
            ],
            shellAllowlist: [
                ...new Set([
                    ...DEFAULT_SHELL_ALLOWLIST,
                    ...(globalSettings.shellAllowlist ?? []),
                    ...(projectSettings.shellAllowlist ?? []),
                ]),
            ],
            shellBanlist: [
                ...(globalSettings.shellBanlist ?? []),
                ...(projectSettings.shellBanlist ?? []),
            ],
            shellTimeoutMs: projectSettings.shellTimeoutMs ?? globalSettings.shellTimeoutMs ?? 30_000,
        };

        const processText = (text: string, rawArgs: string): string => {
            const errors: string[] = [];
            let transformed = text;
            for (const match of text.matchAll(includePattern)) {
                const replacement = resolveGsdInclude(match, ctx.cwd, pkgHarness, errors);
                if (replacement !== null) transformed = transformed.replace(match[0], replacement);
            }

            if (errors.length > 0) {
                ctx.ui.notify(`❌ GSD include failed:\n${errors.map((error) => `  • ${error}`).join("\n")}`, "error");
            }
            if (!transformed.includes("<gsd-")) return transformed;

            try {
                const virtualPath = join(ctx.cwd, ".pi", "gsd", "workflows", "_message.md");
                return processWxpTrustedContent(
                    transformed,
                    virtualPath,
                    wxpSecurity,
                    ctx.cwd,
                    pkgRoot,
                    rawArgs,
                    (message, level) => ctx.ui.notify(message, level === "error" ? "error" : "info"),
                );
            } catch (error) {
                if (error instanceof WxpProcessingError) {
                    ctx.ui.notify(error.message, "error");
                    return wxpFailureFallback();
                }
                throw error;
            }
        };

        for (const msg of event.messages) {
            if (msg.role !== "user") continue;
            const cached = cachedMessages.get(msg.timestamp);

            if (typeof msg.content === "string") {
                if (cached?.kind === "string") {
                    msg.content = cached.content;
                    continue;
                }
                if (!msg.content.includes("<gsd-")) continue;

                const content = processText(msg.content, extractRawArguments(msg.content));
                const record: WxpMessageCache = { timestamp: msg.timestamp, kind: "string", content };
                cachedMessages.set(msg.timestamp, record);
                pi.appendEntry(WXP_MESSAGE_CACHE_TYPE, record);
                msg.content = content;
                continue;
            }

            if (!Array.isArray(msg.content)) continue;
            const blocks = msg.content as Array<{ type: string; text?: string }>;
            if (cached?.kind === "blocks") {
                const cachedBlocks = new Map(cached.blocks.map((block) => [block.index, block.text]));
                for (let index = 0; index < blocks.length; index++) {
                    const block = blocks[index];
                    const cachedText = cachedBlocks.get(index);
                    if (block.type === "text" && cachedText !== undefined) block.text = cachedText;
                }
                continue;
            }
            if (!blocks.some((block) => block.type === "text" && block.text?.includes("<gsd-"))) continue;

            const rawArgs = extractRawArguments(
                blocks
                    .filter((block) => block.type === "text")
                    .map((block) => block.text ?? "")
                    .join("\n"),
            );
            const transformedBlocks: WxpTextBlock[] = [];
            for (let index = 0; index < blocks.length; index++) {
                const block = blocks[index];
                if (block.type !== "text" || block.text === undefined) continue;
                const text = block.text.includes("<gsd-") ? processText(block.text, rawArgs) : block.text;
                block.text = text;
                transformedBlocks.push({ index, text });
            }

            const record: WxpMessageCache = {
                timestamp: msg.timestamp,
                kind: "blocks",
                blocks: transformedBlocks,
            };
            cachedMessages.set(msg.timestamp, record);
            pi.appendEntry(WXP_MESSAGE_CACHE_TYPE, record);
        }

        return { messages: event.messages };
    });

    // ── session_start: GSD update check ──────────────────────────────────────
    pi.on("session_start", async (_event, ctx) => {
        // Copy-on-first-run harness distribution (HRN-01, HRN-03)
        try {
            const extFile = typeof __filename !== "undefined" ? __filename : "";
            const pkgRoot = join(dirname(extFile), "..");
            const pkgHarness = join(pkgRoot, "gsd");
            const projectHarness = join(ctx.cwd, ".pi", "gsd");
            if (existsSync(pkgHarness)) {
                const { symlinksReplaced } = copyHarness(pkgHarness, projectHarness);
                if (symlinksReplaced > 0) {
                    ctx.ui.notify(
                        `ℹ️ GSD: Replaced ${symlinksReplaced} symlink(s) in .pi/gsd/ with real file copies.`,
                        "info",
                    );
                }

                // Version-aware update detection (HRN-02)
                try {
                    const pkgJsonPath = join(pkgRoot, "package.json");
                    if (existsSync(pkgJsonPath)) {
                        const pkgVersion = (JSON.parse(readFileSync(pkgJsonPath, "utf8")) as { version?: string }).version ?? "0.0.0";
                        const outdated: string[] = [];
                        // Check a sample of key workflow files for version drift
                        const sampleFiles = ["workflows/execute-phase.md", "workflows/plan-phase.md"];
                        for (const rel of sampleFiles) {
                            const projFile = join(projectHarness, rel);
                            if (!existsSync(projFile)) continue;
                            const content = readFileSync(projFile, "utf8");
                            const vtag = readWorkflowVersionTag(content);
                            if (!vtag || vtag.doNotUpdate) continue;
                            if (vtag.version !== pkgVersion) outdated.push(rel);
                        }
                        if (outdated.length > 0) {
                            ctx.ui.notify(
                                `ℹ️ GSD harness update available (package v${pkgVersion}).\n` +
                                `Outdated files: ${outdated.join(", ")}\n` +
                                `Run: pi-gsd-tools harness update [y|n|pick|diff]`,
                                "info",
                            );
                        }
                    }
                } catch { /* silent */ }
            }
        } catch { /* silent */ }
        try {
            const cacheDir = join(homedir(), ".pi", "cache");
            const cacheFile = join(cacheDir, "gsd-update-check.json");
            const CACHE_TTL_SECONDS = 86_400; // 24 hours

            // Show cached update notification if available
            if (existsSync(cacheFile)) {
                try {
                    const cache = JSON.parse(readFileSync(cacheFile, "utf8")) as {
                        update_available?: boolean;
                        installed?: string;
                        latest?: string;
                        checked?: number;
                    };
                    const ageSeconds =
                        Math.floor(Date.now() / 1000) - (cache.checked ?? 0);

                    if (cache.update_available && cache.latest) {
                        ctx.ui.notify(
                            `GSD update available: ${cache.installed ?? "?"} → ${cache.latest}. Run: npm i -g pi-gsd`,
                            "info",
                        );
                    }

                    // Cache is fresh - skip network check
                    if (ageSeconds < CACHE_TTL_SECONDS) return;
                } catch {
                    // Corrupt cache - fall through to fresh check
                }
            }

            // Run network check asynchronously after 3 s to avoid blocking startup
            setTimeout(() => {
                try {
                    mkdirSync(cacheDir, { recursive: true });

                    // Resolve installed version from project or global GSD install
                    let installed = "0.0.0";
                    const versionPaths = [
                        join(ctx.cwd, ".pi", "gsd", "VERSION"),
                        join(homedir(), ".pi", "gsd", "VERSION"),
                    ];
                    for (const vp of versionPaths) {
                        if (existsSync(vp)) {
                            try {
                                installed = readFileSync(vp, "utf8").trim();
                                break;
                            } catch {
                                /* skip unreadable */
                            }
                        }
                    }

                    let latest: string | null = null;
                    try {
                        latest = execSync("npm view pi-gsd version", {
                            encoding: "utf8",
                            timeout: 10_000,
                            windowsHide: true,
                        }).trim();
                    } catch {
                        /* offline or npm unavailable */
                    }

                    writeFileSync(
                        cacheFile,
                        JSON.stringify({
                            update_available:
                                latest !== null &&
                                installed !== "0.0.0" &&
                                installed !== latest,
                            installed,
                            latest: latest ?? "unknown",
                            checked: Math.floor(Date.now() / 1000),
                        }),
                    );
                } catch {
                    /* silent fail */
                }
            }, 3_000);
        } catch {
            /* silent fail - never throw from session_start */
        }
    });

    // ── tool_call: workflow guard (advisory only, never blocking) ────────────
    pi.on("tool_call", async (event, ctx) => {
        try {
            // Only guard write and edit tool calls
            if (event.toolName !== "write" && event.toolName !== "edit")
                return undefined;

            const filePath = (event.input as { path?: string }).path ?? "";

            // Allow .planning/ edits (GSD state management)
            if (filePath.includes(".planning/")) return undefined;

            // Allow common config/docs files that don't need GSD tracking
            const allowed = [
                /\.gitignore$/,
                /\.env/,
                /AGENTS\.md$/,
                /settings\.json$/,
                /pi-gsd-hooks\.ts$/,
            ];
            if (allowed.some((p) => p.test(filePath))) return undefined;

            // Only activate when GSD project has workflow_guard enabled
            const configPath = join(ctx.cwd, ".planning", "config.json");
            if (!existsSync(configPath)) return undefined; // No GSD project

            try {
                const config = JSON.parse(readFileSync(configPath, "utf8")) as {
                    hooks?: { workflow_guard?: boolean };
                };
                if (!config.hooks?.workflow_guard) return undefined; // Guard disabled (default)
            } catch {
                return undefined;
            }

            // Advisory only - never block tool execution
            const fileName = filePath.split("/").pop() ?? filePath;
            ctx.ui.notify(
                `⚠️ GSD: Editing ${fileName} outside a GSD workflow. Consider /gsd-fast or /gsd-quick to maintain state tracking.`,
                "info",
            );
        } catch {
            /* silent fail - never block tool execution */
        }

        return undefined;
    });

    // ── Instant commands (zero LLM, deterministic output) ────────────────────

    // JSON shapes returned by pi-gsd-tools
    interface GsdPhase {
        number: string;
        name: string;
        plans: number;
        summaries: number;
        status: string;
    }
    interface GsdProgress {
        milestone_version: string;
        milestone_name: string;
        phases: GsdPhase[];
        total_plans: number;
        total_summaries: number;
        percent: number;
    }
    interface GsdStats extends GsdProgress {
        phases_completed: number;
        phases_total: number;
        plan_percent: number;
        requirements_total: number;
        requirements_complete: number;
        git_commits: number;
        git_first_commit_date: string;
        last_activity: string;
    }
    interface GsdState {
        milestone: string;
        milestone_name: string;
        status: string;
        last_activity: string;
        progress: {
            total_phases: string;
            completed_phases: string;
            total_plans: string;
            completed_plans: string;
        };
    }
    interface GsdHealth {
        status: string;
        errors: Array<{ code: string; message: string; fix?: string; repairable?: boolean }>;
        warnings: Array<{ code: string; message: string; fix?: string; repairable?: boolean }>;
        repairable_count?: number;
        repairs_performed?: Array<{ action: string; success: boolean; path?: string; error?: string }>;
    }

    const runJson = <T>(args: string, cwd: string): T | null => {
        try {
            const raw = execSync(
                `pi-gsd-tools ${args} --raw --cwd ${JSON.stringify(cwd)}`,
                { encoding: "utf8", timeout: 10_000, windowsHide: true },
            ).trim();
            return JSON.parse(raw) as T;
        } catch {
            return null;
        }
    };

    const bar = (pct: number, width = 20): string => {
        const filled = Math.round((pct / 100) * width);
        return "█".repeat(filled) + "░".repeat(width - filled);
    };

    const cap = (s: string, max = 42): string =>
        s.length > max ? s.slice(0, max - 1) + "…" : s;

    /** Derive the next GSD action from phase data - no LLM needed. */
    const nextSteps = (phases: GsdPhase[]): string[] => {
        const pending = phases.filter((p) => p.status !== "Complete");
        if (pending.length === 0) {
            return [
                "  ✅ All phases complete!",
                "  → /gsd-audit-milestone      Review before archiving",
                "  → /gsd-complete-milestone   Archive and start next",
            ];
        }
        // Prioritise in-progress > planned > not started
        const next =
            pending.find((p) => p.status === "In Progress") ??
            pending.find((p) => p.status === "Planned") ??
            pending[0];
        const n = next.number;
        const lines: string[] = [`  ⏳ Phase ${n}: ${cap(next.name)}`];
        if (next.plans === 0) {
            lines.push(`  → /gsd-discuss-phase ${n}    Gather context first`);
            lines.push(`  → /gsd-plan-phase ${n}       Jump straight to planning`);
        } else if (next.summaries < next.plans) {
            lines.push(
                `  → /gsd-execute-phase ${n}    ${next.summaries}/${next.plans} plans done`,
            );
        } else {
            lines.push(`  → /gsd-verify-work ${n}      All plans done, verify UAT`);
        }
        lines.push(`  → /gsd-next                Auto-advance`);
        if (pending.length > 1) {
            lines.push(
                `  (+ ${pending.length - 1} more phase${pending.length > 2 ? "s" : ""} pending)`,
            );
        }
        return lines;
    };

    const reconcile = (cwd: string): void => {
		try { runJson("state reconcile", cwd); } catch { /* silent */ }
	};

	const formatProgress = (
        cwd: string,
    ): { text: string; data: GsdProgress | null } => {
		reconcile(cwd);
        const data = runJson<GsdProgress>("progress json", cwd);
        if (!data)
            return {
                text: "❌ No GSD project found. Run /gsd-new-project to initialise.",
                data: null,
            };

        const done = data.phases.filter((p) => p.status === "Complete").length;
        const total = data.phases.length;
        const phasePct = total > 0 ? Math.round((done / total) * 100) : 0;
        const planPct =
            data.total_plans > 0
                ? Math.round((data.total_summaries / data.total_plans) * 100)
                : 0;

        const lines = [
            `━━ GSD Progress ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
            `📋  ${data.milestone_name} (${data.milestone_version})`,
            ``,
            `Phases  ${bar(phasePct)}  ${done}/${total} (${phasePct}%)`,
            `Plans   ${bar(planPct)}  ${data.total_summaries}/${data.total_plans} (${planPct}%)`,
            ``,
            `Next steps:`,
            ...nextSteps(data.phases),
            ``,
            `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
        ];
        return { text: lines.join("\n"), data };
    };

    const formatStats = (
        cwd: string,
    ): { text: string; data: GsdStats | null } => {
		reconcile(cwd);
        const data = runJson<GsdStats>("stats json", cwd);
        if (!data)
            return {
                text: "❌ No GSD project found. Run /gsd-new-project to initialise.",
                data: null,
            };

        const reqPct =
            data.requirements_total > 0
                ? Math.round(
                    (data.requirements_complete / data.requirements_total) * 100,
                )
                : 0;

        const lines = [
            `━━ GSD Stats ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
            `📋  ${data.milestone_name} (${data.milestone_version})`,
            ``,
            `Phases  ${bar(data.percent)}  ${data.phases_completed}/${data.phases_total} (${data.percent}%)`,
            `Plans   ${bar(data.plan_percent)}  ${data.total_summaries}/${data.total_plans} (${data.plan_percent}%)`,
            `Reqs    ${bar(reqPct)}  ${data.requirements_complete}/${data.requirements_total} (${reqPct}%)`,
            ``,
            `🗂  Git commits:   ${data.git_commits}`,
            `📅  Started:       ${data.git_first_commit_date}`,
            `📅  Last activity: ${data.last_activity}`,
            ``,
            `Next steps:`,
            ...nextSteps(data.phases),
            ``,
            `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
        ];
        return { text: lines.join("\n"), data };
    };

    const formatHealth = (cwd: string, repair: boolean): string => {
        const data = runJson<GsdHealth>(
            `validate health${repair ? " --repair" : ""}`,
            cwd,
        );
        if (!data)
            return "❌ No GSD project found. Run /gsd-new-project to initialise.";

        const icon =
            data.status === "healthy" ? "✅" : data.status === "broken" ? "❌" : "⚠️";
        const lines = [
            `━━ GSD Health ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
            `${icon}  Status: ${data.status.toUpperCase()}`,
        ];

        if (data.errors?.length) {
            lines.push(``, `Errors (${data.errors.length}):`);
            for (const e of data.errors) {
                lines.push(`  ✗ [${e.code}] ${e.message}`);
                if (e.fix) lines.push(`      fix: ${e.fix}`);
            }
        }
        if (data.warnings?.length) {
            lines.push(``, `Warnings (${data.warnings.length}):`);
            for (const w of data.warnings) {
                lines.push(`  ⚠ [${w.code}] ${w.message}`);
            }
        }
        if (data.repairs_performed?.length) {
            lines.push(``, `Repairs performed (${data.repairs_performed.length}):`);
            for (const r of data.repairs_performed) {
                lines.push(`  ${r.success ? "✓" : "✗"} ${r.action}${r.path ? ` → ${r.path}` : ""}${r.error ? `: ${r.error}` : ""}`);
            }
        }
        if (data.status !== "healthy" && !repair && (data.repairable_count ?? 0) > 0) {
            lines.push(``, `  → /gsd-health --repair   Auto-fix ${data.repairable_count} issue(s)`);
        }
        lines.push(``, `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
        return lines.join("\n");
    };

    /** Derive the suggested next command string from phase data. */
    const nextCommand = (phases: GsdPhase[]): string | null => {
        const pending = phases.filter((p) => p.status !== "Complete");
        if (pending.length === 0) return "/gsd-audit-milestone";
        // Prioritise in-progress > planned > not started
        const next =
            pending.find((p) => p.status === "In Progress") ??
            pending.find((p) => p.status === "Planned") ??
            pending[0];
        const n = next.number;
        if (next.plans === 0) return `/gsd-discuss-phase ${n}`;
        if (next.summaries < next.plans) return `/gsd-execute-phase ${n}`;
        return `/gsd-verify-work ${n}`;
    };

    pi.registerCommand("gsd-progress", {
        description: "Show project progress with next steps (instant)",
        handler: async (_args, ctx) => {
            const { text, data } = formatProgress(ctx.cwd);
            ctx.ui.notify(text, "info");
            // Pivot affordance: pre-fill the editor with the most relevant next action
            // so the user can run it, modify it, or just type something else entirely
            if (data) {
                const cmd = nextCommand(data.phases);
                if (cmd) ctx.ui.setEditorText(cmd);
            }
        },
    });

    pi.registerCommand("gsd-stats", {
        description: "Show project statistics (instant)",
        handler: async (_args, ctx) => {
            const { text, data } = formatStats(ctx.cwd);
            ctx.ui.notify(text, "info");
            if (data) {
                const cmd = nextCommand(data.phases);
                if (cmd) ctx.ui.setEditorText(cmd);
            }
        },
    });

    pi.registerCommand("gsd-health", {
        description: "Check .planning/ integrity (instant)",
        handler: async (args, ctx) => {
            ctx.ui.notify(
                formatHealth(ctx.cwd, !!args?.includes("--repair")),
                "info",
            );
        },
        getArgumentCompletions: (prefix) => {
            const options = [
                { value: "--repair", label: "--repair  Auto-fix issues" },
            ];
            return options.filter((o) => o.value.startsWith(prefix));
        },
    });

    pi.registerCommand("gsd-next", {
        description: "Auto-advance to the next GSD action (instant, no LLM)",
        handler: async (_args, ctx) => {
			reconcile(ctx.cwd);
            const data = runJson<GsdProgress>("progress json", ctx.cwd);
            if (!data) {
                ctx.ui.notify(
                    "❌ No GSD project found. Run /gsd-new-project to initialise.",
                    "error",
                );
                ctx.ui.setEditorText("/gsd-new-project");
                return;
            }

            const pending = data.phases.filter((p) => p.status !== "Complete");

            if (pending.length === 0) {
                ctx.ui.notify(
                    [
                        `━━ GSD Next ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
                        `✅  All phases complete!`,
                        `→   /gsd-audit-milestone`,
                        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
                    ].join("\n"),
                    "info",
                );
                ctx.ui.setEditorText("/gsd-audit-milestone");
                return;
            }

            const next = pending[0];
            const n = next.number;
            let action: string;
            let reason: string;

            if (next.plans === 0) {
                action = `/gsd-discuss-phase ${n}`;
                reason = `Phase ${n} has no plans yet - start with discussion`;
            } else if (next.summaries < next.plans) {
                action = `/gsd-execute-phase ${n}`;
                reason = `Phase ${n}: ${next.summaries}/${next.plans} plans done - continue execution`;
            } else {
                action = `/gsd-verify-work ${n}`;
                reason = `Phase ${n}: all plans done - verify UAT`;
            }

            ctx.ui.notify(
                [
                    `━━ GSD Next ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
                    `⏩  ${reason}`,
                    `→   ${action}`,
                    ...(pending.length > 1
                        ? [
                            `    (${pending.length - 1} more phase${pending.length > 2 ? "s" : ""} pending after this)`,
                        ]
                        : []),
                    `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
                ].join("\n"),
                "info",
            );
            ctx.ui.setEditorText(action);
        },
    });

    pi.registerCommand("gsd-help", {
        description: "List all GSD commands (instant)",
        handler: async (_args, ctx) => {
            ctx.ui.notify(
                [
                    "━━ GSD Commands ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
                    "Lifecycle:",
                    "  /gsd-new-project        Initialise project",
                    "  /gsd-new-milestone      Start next milestone",
                    "  /gsd-discuss-phase N    Discuss before planning",
                    "  /gsd-plan-phase N       Create phase plan",
                    "  /gsd-execute-phase N    Execute phase",
                    "  /gsd-verify-work N      UAT testing",
                    "  /gsd-validate-phase N   Validate completion",
                    "  /gsd-next               Auto-advance",
                    "  /gsd-autonomous         Run all phases",
                    "  /gsd-plan-milestone     Plan all phases at once",
                    "  /gsd-execute-milestone  Execute all phases with gates",
                    "",
                    "Quick:",
                    "  /gsd-quick <task>       Tracked ad-hoc task",
                    "  /gsd-fast <task>        Inline, no subagents",
                    "  /gsd-do <text>          Route automatically",
                    "  /gsd-debug              Debug session",
                    "",
                    "Instant (no LLM):",
                    "  /gsd-progress           Progress + next steps",
                    "  /gsd-stats              Full statistics",
                    "  /gsd-health [--repair]  .planning/ integrity",
                    "  /gsd-help               This list",
                    "",
                    "Management:",
                    "  /gsd-setup-pi           Wire pi extension",
                    "  /gsd-set-profile <p>    quality|balanced|budget",
                    "  /gsd-settings           Workflow toggles",
                    "  /gsd-progress           Roadmap overview",
                    "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
                ].join("\n"),
                "info",
            );
        },
    });

    // ── tool_result: context usage monitor ───────────────────────────────────
    const WARNING_THRESHOLD = 35; // warn when remaining % ≤ 35
    const CRITICAL_THRESHOLD = 25; // critical when remaining % ≤ 25
    const DEBOUNCE_CALLS = 5; // minimum tool uses between repeated warnings

    let callsSinceWarn = 0;
    let lastLevel: "warning" | "critical" | null = null;

    pi.on("tool_result", async (_event, ctx) => {

        try {
            const usage: ContextUsage | undefined = ctx.getContextUsage();
            if (!usage || usage.percent === null) return undefined;

            const usedPct = Math.round(usage.percent);
            const remaining = 100 - usedPct;

            // Below warning threshold - just increment debounce counter
            if (remaining > WARNING_THRESHOLD) {
                callsSinceWarn++;
                return undefined;
            }

            // Respect opt-out via project config
            const configPath = join(ctx.cwd, ".planning", "config.json");
            if (existsSync(configPath)) {
                try {
                    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
                        hooks?: { context_warnings?: boolean };
                    };
                    if (config.hooks?.context_warnings === false) return undefined;
                } catch {
                    /* ignore config errors */
                }
            }

            const isCritical = remaining <= CRITICAL_THRESHOLD;
            const currentLevel: "warning" | "critical" = isCritical
                ? "critical"
                : "warning";

            callsSinceWarn++;

            // Debounce - allow severity escalation (warning → critical bypasses debounce)
            const severityEscalated =
                currentLevel === "critical" && lastLevel === "warning";
            if (
                lastLevel !== null &&
                callsSinceWarn < DEBOUNCE_CALLS &&
                !severityEscalated
            ) {
                return undefined;
            }

            callsSinceWarn = 0;
            lastLevel = currentLevel;

            const isGsdActive = existsSync(join(ctx.cwd, ".planning", "STATE.md"));

            let msg: string;
            if (isCritical) {
                msg = isGsdActive
                    ? `🔴 CONTEXT CRITICAL: ${usedPct}% used (${remaining}% left). GSD state is in STATE.md. Inform user to run /gsd-pause-work.`
                    : `🔴 CONTEXT CRITICAL: ${usedPct}% used (${remaining}% left). Inform user context is nearly exhausted.`;
            } else {
                msg = isGsdActive
                    ? `⚠️ CONTEXT WARNING: ${usedPct}% used (${remaining}% left). Avoid starting new complex work.`
                    : `⚠️ CONTEXT WARNING: ${usedPct}% used (${remaining}% left). Context is getting limited.`;
            }

            ctx.ui.notify(msg, isCritical ? "error" : "info");
        } catch {
            /* silent fail - never throw from tool_result */
        }

        return undefined;
    });
}
