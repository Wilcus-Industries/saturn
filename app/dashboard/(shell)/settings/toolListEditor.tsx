"use client";

import { useState } from "react";
import { MAX_MCP_TOOLS, type McpTool } from "@/lib/registry";

// each tool gets a 3-position access switch mapping onto {enabled, access}:
// off = disabled, read = enabled read-only, read+write = enabled write.
// Positions the tool's *declared* capability contradicts are disabled —
// "read" when the server explicitly marks the tool write-capable (canCallTool
// in lib/registry.ts blocks those calls), "read+write" on a declared-read-only
// tool (grants nothing). Undeclared capability leaves every position open:
// the grant is the user's own classification there.
const SEGMENTS: {
    label: string;
    patch: Partial<McpTool>;
    isActive: (t: McpTool) => boolean;
    isDisabled: (t: McpTool) => boolean;
    disabledTitle: string;
    activeClass: string;
}[] = [
    {
        label: "Off",
        patch: { enabled: false },
        isActive: (t) => !t.enabled,
        isDisabled: () => false,
        disabledTitle: "",
        activeClass: "bg-foreground/15 text-foreground",
    },
    {
        label: "Read",
        patch: { enabled: true, access: "read" },
        isActive: (t) => t.enabled && t.access === "read",
        isDisabled: (t) => t.readOnly === false,
        disabledTitle:
            "Server declares this tool write-capable — a read-only grant can't be enforced.",
        activeClass: "bg-blue-500/20 text-blue-400",
    },
    {
        label: "Read+write",
        patch: { enabled: true, access: "write" },
        isActive: (t) => t.enabled && t.access === "write",
        isDisabled: (t) => t.readOnly === true,
        disabledTitle: "Server declares this tool read-only — read is all it can do.",
        activeClass: "bg-yellow-500/20 text-yellow-500",
    },
];

// per-tool allowlist rows for an MCP server; serialized into a hidden
// "tools" field so the surrounding form can submit it as one string.
// `fixed` = the set itself is not the user's to edit (Saturn's builtins):
// names are text, and there is nothing to add or remove — only the switches.
export default function ToolListEditor({
    initial,
    fixed = false,
}: {
    initial: McpTool[];
    fixed?: boolean;
}) {
    const [tools, setTools] = useState<McpTool[]>(initial);

    const update = (index: number, patch: Partial<McpTool>) =>
        setTools(tools.map((t, i) => (i === index ? { ...t, ...patch } : t)));

    return (
        <div className={"flex flex-col gap-2"}>
            <span className={"font-mono text-xs text-gray-400"}>Tools</span>

            {tools.length === 0 && (
                <p className={"font-mono text-xs text-gray-400"}>
                    No tools allowed yet — add the tools this server may expose.
                </p>
            )}

            {tools.map((tool, i) => (
                <div key={i} className={"flex items-center gap-2"}>
                    <div className={"flex min-w-0 flex-1 flex-col gap-0.5"}>
                        {fixed ? (
                            <span className={"truncate font-mono text-sm"}>{tool.name}</span>
                        ) : (
                            <input
                                value={tool.name}
                                onChange={(e) => update(i, { name: e.target.value })}
                                placeholder={"Tool name"}
                                aria-label={`Tool ${i + 1} name`}
                                className={`min-w-0 rounded-lg border border-foreground/15 bg-background px-3 py-2
                                    font-mono text-sm`}
                            />
                        )}
                        {tool.description && (
                            <span
                                title={tool.description}
                                className={"line-clamp-2 font-mono text-[11px] text-gray-500"}
                            >
                                {tool.description}
                            </span>
                        )}
                    </div>
                    <div
                        role={"radiogroup"}
                        aria-label={`Tool ${i + 1} access`}
                        className={"flex shrink-0 overflow-hidden rounded-lg border border-foreground/15"}
                    >
                        {SEGMENTS.map((segment) => {
                            const active = segment.isActive(tool);
                            // an active-but-disabled segment stays visible so a
                            // stale stored grant is apparent, just not clickable
                            const disabled = segment.isDisabled(tool);
                            return (
                                <button
                                    key={segment.label}
                                    type={"button"}
                                    role={"radio"}
                                    aria-checked={active}
                                    disabled={disabled}
                                    title={disabled ? segment.disabledTitle : undefined}
                                    onClick={() => update(i, segment.patch)}
                                    className={`px-2 py-2 font-mono text-xs transition-colors
                                        duration-200 ${active
                                            ? segment.activeClass
                                            : disabled
                                              ? "cursor-not-allowed text-gray-600"
                                              : "text-gray-400 hover:text-foreground"}`}
                                >
                                    {segment.label}
                                </button>
                            );
                        })}
                    </div>
                    {!fixed && (
                        <button
                            type={"button"}
                            onClick={() => setTools(tools.filter((_, j) => j !== i))}
                            aria-label={`Remove tool ${i + 1}`}
                            className={"px-1 font-mono text-sm text-gray-400 hover:text-red-500"}
                        >
                            ✕
                        </button>
                    )}
                </div>
            ))}

            {!fixed && tools.length < MAX_MCP_TOOLS && (
                <button
                    type={"button"}
                    onClick={() =>
                        setTools([...tools, { name: "", access: "read", enabled: true }])
                    }
                    className={`self-start rounded-lg border border-dashed border-foreground/30 px-2 py-1
                        font-mono text-xs text-gray-400 transition-colors duration-200
                        hover:border-foreground hover:text-foreground`}
                >
                    + Add tool
                </button>
            )}

            {/* strict triple only — discovered description/params stay in the
                store (save_mcp_server re-attaches them by name) and off the wire */}
            <input
                type={"hidden"}
                name={"tools"}
                value={JSON.stringify(
                    tools.map(({ name, access, enabled }) => ({ name, access, enabled })),
                )}
            />
        </div>
    );
}
