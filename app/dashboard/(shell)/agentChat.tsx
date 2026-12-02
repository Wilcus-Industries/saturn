"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
    AssistantRuntimeProvider,
    MessagePrimitive,
    ThreadPrimitive,
    useExternalStoreRuntime,
    type ThreadMessageLike,
    type ToolCallMessagePartProps,
} from "@assistant-ui/react";
import { MarkdownTextPrimitive } from "@assistant-ui/react-markdown";
import remarkGfm from "remark-gfm";
import AsciiSaturn from "@/app/dashboard/asciiSaturn";
import type { ProviderModels } from "@/app/dashboard/(shell)/workflows/designer/designer";
import AgentComposer from "./agentComposer";
// the transcript lives in module state so it survives this component being
// unmounted by the dashboard → designer navigation, and so the module-scope
// `saturn-delta` listener has somewhere to write
import {
    getMessages,
    getStreaming,
    onGraph as subscribeGraph,
    requestHandoff,
    send,
    serverMessages,
    serverStreaming,
    stop,
    subscribe,
    type ChatMessage,
    type ToolPart,
} from "./agentChatStore";

export type { ChatMessage, Part, ToolPart } from "./agentChatStore";

// hero exit duration — keep in sync with .agent-exit in globals.css. A timeout
// (not animationend) drives unmount so reduced-motion, where the animation is
// suppressed, still tears the hero down.
const HERO_EXIT_MS = 340;

// tool name's first token → what the row says while it happens. A literal map,
// not a parser: unknown prefixes just show the name with the underscores out.
const VERBS: Record<string, string> = {
    list: "Listing",
    get: "Reading",
    create: "Creating",
    update: "Updating",
    delete: "Deleting",
    save: "Saving",
    run: "Running",
    validate: "Validating",
    search: "Searching",
    forget: "Forgetting",
};
function toolLabel(name: string): string {
    const [head, ...rest] = name.split("_");
    const verb = VERBS[head];
    if (verb) return `${verb} ${rest.join(" ")}`.trim();
    const plain = name.replace(/_/g, " ");
    return plain.charAt(0).toUpperCase() + plain.slice(1);
}

const STATUS_WORD = { run: "running", ok: "done", err: "failed" } as const;

// tools carrying a workflow id — create_workflow returns one, the rest were
// called with one
const ARG_ID_TOOLS = new Set(["save_graph", "get_workflow", "update_workflow", "run_workflow"]);

function handoffId(p: ToolPart): string | null {
    if (p.status !== "ok") return null;
    const src = p.name === "create_workflow" ? p.result : ARG_ID_TOOLS.has(p.name) ? p.args : null;
    if (!src) return null;
    try {
        const id = (JSON.parse(src) as { id?: unknown }).id;
        return typeof id === "string" ? id : null;
    } catch {
        return null; // model-written JSON — unparseable just means no chip
    }
}

const pretty = (raw: string): string => {
    try {
        return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
        return raw; // args arrive mid-stream-truncated in pathological cases
    }
};

// one tool call — chrome sitting between the grey reasoning and the white
// answer, never content. The glyph carries the status (colour alone wouldn't);
// clicking expands the raw arguments + result.
function ToolRow({ part, onOpen }: { part: ToolPart; onOpen?: (id: string) => void }) {
    const [open, setOpen] = useState(false);
    const handoff = onOpen ? handoffId(part) : null;

    return (
        <div className={"flex flex-col items-start gap-1"}>
            <button
                type={"button"}
                aria-expanded={open}
                aria-label={`${toolLabel(part.name)} — ${STATUS_WORD[part.status]}`}
                onClick={() => setOpen((o) => !o)}
                className={
                    "flex cursor-pointer items-center gap-1.5 rounded-full bg-foreground/[0.05] " +
                    "px-2.5 py-1 font-mono text-xs text-gray-400/80 transition-colors " +
                    "hover:bg-foreground/10 hover:text-foreground"
                }
            >
                {part.status === "run" ? (
                    <span
                        aria-hidden
                        className={"h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-400 motion-reduce:animate-none"}
                    />
                ) : (
                    <span
                        aria-hidden
                        className={part.status === "ok" ? "text-green-400" : "text-red-400"}
                    >
                        {part.status === "ok" ? "✓" : "✗"}
                    </span>
                )}
                <span>{toolLabel(part.name)}</span>
            </button>

            {open && (
                <pre
                    className={
                        "max-h-60 w-full overflow-auto whitespace-pre-wrap break-words rounded-lg " +
                        "bg-foreground/[0.04] p-3 font-mono text-[10px] leading-relaxed " +
                        "text-gray-400/80"
                    }
                >
                    {pretty(part.args)}
                    {part.result ? `\n\n${part.result}` : ""}
                </pre>
            )}

            {onOpen && handoff && (
                <button
                    type={"button"}
                    onClick={() => onOpen(handoff)}
                    className={
                        "cursor-pointer font-mono text-xs text-gray-400/80 underline " +
                        "underline-offset-2 transition-colors hover:text-foreground"
                    }
                >
                    Open in designer →
                </button>
            )}
        </div>
    );
}

// The store's ChatMessage → assistant-ui's message shape. The store stays the
// only source: assistant-ui renders it (markdown, scroll anchoring) and never
// owns a copy. A compaction marker rides as a `system` message; a failed turn's
// error rides in `metadata.custom` so the assistant row can print it.
function convert(m: ChatMessage, i: number): ThreadMessageLike {
    const id = String(i);
    if (m.role === "user") return { id, role: "user", content: m.content };
    if (m.role === "summary") return { id, role: "system", content: m.content };
    return {
        id,
        role: "assistant",
        content: m.parts.map((p) =>
            p.kind === "tool"
                ? {
                      type: "tool-call",
                      toolCallId: p.id,
                      toolName: p.name,
                      argsText: p.args,
                      result: p.result,
                      isError: p.status === "err",
                  }
                : { type: p.kind, text: p.text },
        ),
        metadata: { custom: m.error ? { error: m.error } : undefined },
    };
}

// assistant-ui's tool-call props → the store's ToolPart that ToolRow reads
const toToolPart = (p: ToolCallMessagePartProps): ToolPart => ({
    kind: "tool",
    id: p.toolCallId,
    name: p.toolName,
    args: p.argsText,
    status: p.isError ? "err" : p.result === undefined ? "run" : "ok",
    result: typeof p.result === "string" ? p.result : undefined,
});

// A link in a reply opens in a new tab, so a click never takes the chat away.
// The href is model-written: only http(s) becomes a link, anything else stays
// text with its href on hover.
function MdLink({ href, children }: { href?: string; children?: React.ReactNode }) {
    const className = "underline decoration-foreground/30 underline-offset-2";
    return href && /^https?:\/\//i.test(href) ? (
        <a href={href} target={"_blank"} rel={"noopener noreferrer"} className={className + " hover:decoration-foreground"}>
            {children}
        </a>
    ) : (
        <span title={href} className={className}>
            {children}
        </span>
    );
}

const MarkdownText = () => (
    <MarkdownTextPrimitive
        remarkPlugins={[remarkGfm]}
        components={{ a: MdLink }}
        className={"md text-[15px] leading-relaxed"}
    />
);

const Reasoning = ({ text }: { text: string }) => (
    <p className={"whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-gray-400/80"}>
        {text}
    </p>
);

export default function AgentChat({
    models,
    workflowId,
    onGraph,
    panel,
}: {
    // one entry per connected provider; empty = none connected — the composer
    // still renders its fallback list, but the message would fail, so one line
    // says why. `undefined` is that list still loading: the transcript never
    // waits on it (that command waits on the network), and the line that would
    // accuse the user of connecting no provider has to wait for the answer.
    models: ProviderModels[] | undefined;
    workflowId?: string;
    onGraph?: (graph: unknown) => void;
    panel?: boolean;
}) {
    const messages = useSyncExternalStore(subscribe, getMessages, serverMessages);
    const streaming = useSyncExternalStore(subscribe, getStreaming, serverStreaming);
    // the hero (ascii + greeting) is a centered overlay dismissed by the first
    // message; `heroExiting` keeps it mounted for one exit animation past that
    const [heroExiting, setHeroExiting] = useState(false);
    const heroVisible = messages.length === 0 || heroExiting;
    // shared with the composer's starter box so the two can never drift out of
    // step — they enter and leave as one thing
    const heroAnim = heroVisible ? (heroExiting ? "agent-exit" : "agent-enter") : "";

    const router = useRouter();

    // assistant-ui reads the store, it does not hold the conversation. Sends go
    // through our own composer (per-session drafts, model, effort), so the
    // runtime's own send path is never used — `onNew` exists only because the
    // adapter requires it.
    const runtime = useExternalStoreRuntime({
        messages,
        isRunning: streaming,
        convertMessage: convert,
        onNew: async () => {},
        onCancel: async () => void stop(),
    });

    // a graph the agent saved lands on the canvas — but only when it is the
    // workflow this chat is docked to (the frame carries every save's id)
    useEffect(() => {
        if (!onGraph || !workflowId) return;
        return subscribeGraph((payload) => {
            const p = (payload ?? {}) as { id?: unknown; graph?: unknown };
            if (p.id === workflowId) onGraph(p.graph);
        });
    }, [onGraph, workflowId]);

    const handleSend = useCallback(
        (text: string, model: string, reasoning: string) => {
            // first message: dismiss the hero with the exit animation
            if (getMessages().length === 0) {
                setHeroExiting(true);
                setTimeout(() => setHeroExiting(false), HERO_EXIT_MS);
            }
            void send(text, model, reasoning, workflowId);
        },
        [workflowId],
    );

    // hand the conversation to the designer's panel and go there. The stream is
    // owned by the server and keyed by session, so a turn still running keeps running
    // across the navigation and finishes in the panel. Never automatic — the
    // chip is a click.
    const openInDesigner = useCallback(
        (id: string) => {
            requestHandoff(id);
            router.push(`/dashboard/workflows/designer?id=${id}`);
        },
        [router],
    );

    // the part renderers. Memoized on the one thing they close over, so a
    // streaming delta does not hand MessagePrimitive.Parts a new config each frame.
    const parts = useMemo(
        () => ({
            Text: MarkdownText,
            Reasoning,
            tools: {
                Fallback: (p: ToolCallMessagePartProps) => (
                    <ToolRow part={toToolPart(p)} onOpen={panel ? undefined : openInDesigner} />
                ),
            },
        }),
        [panel, openInDesigner],
    );

    return (
        <AssistantRuntimeProvider runtime={runtime}>
            <ThreadPrimitive.Root
                className={
                    panel
                        ? "flex h-full flex-col px-3"
                        : // fills whatever its parent leaves it and no more, so <main>
                          // never scrolls and the message list below is the only
                          // scroller. The page root owns the exact height —
                          // 100dvh minus the shell's p-8 (4rem) and its border-t.
                          "flex min-h-0 flex-1 flex-col"
                }
            >
                <div className={"relative flex-1 overflow-hidden"}>
                    {/* message list — scrolls internally, composer stays pinned.
                        The Viewport sticks to the bottom while deltas stream and
                        lets go the moment the user scrolls up. */}
                    <ThreadPrimitive.Viewport role={"log"} aria-label={"Conversation"} className={"absolute inset-0 overflow-y-auto"}>
                        <div className={"mx-auto flex w-full max-w-2xl flex-col gap-6 py-6"}>
                            <ThreadPrimitive.Messages>
                                {({ message: m }) =>
                                    m.role === "system" ? (
                                        /* the turns above this line are still on screen but no
                                           longer re-sent; the notes that replaced them are what
                                           the model reads, so they are readable here too */
                                        <details className={"message-enter group"}>
                                            <summary
                                                className={
                                                    "flex cursor-pointer list-none items-center gap-3 " +
                                                    "font-mono text-xs text-gray-400/80 hover:text-foreground"
                                                }
                                            >
                                                <span className={"h-px flex-1 bg-foreground/10"} />
                                                <span>Earlier history compacted</span>
                                                <span className={"h-px flex-1 bg-foreground/10"} />
                                            </summary>
                                            <p
                                                className={
                                                    "mt-3 whitespace-pre-wrap break-words font-mono text-xs " +
                                                    "leading-relaxed text-gray-400/80"
                                                }
                                            >
                                                {m.content.map((p) => (p.type === "text" ? p.text : "")).join("")}
                                            </p>
                                        </details>
                                    ) : m.role === "user" ? (
                                        <div className={"flex justify-end"}>
                                            <div
                                                className={
                                                    "message-enter max-w-[85%] whitespace-pre-wrap break-words " +
                                                    "rounded-2xl rounded-br-md bg-foreground/[0.07] px-4 py-2.5 " +
                                                    "text-[15px] leading-relaxed"
                                                }
                                            >
                                                <MessagePrimitive.Parts />
                                            </div>
                                        </div>
                                    ) : (
                                        <div className={"message-enter flex flex-col gap-2"}>
                                            <MessagePrimitive.Parts components={parts} />
                                            {/* thinking… before any token arrives */}
                                            {m.content.length === 0 &&
                                                !m.metadata.custom?.error &&
                                                m.isLast &&
                                                streaming && (
                                                    <p className={"font-mono text-xs text-gray-400"}>
                                                        <span className={"animate-pulse motion-reduce:animate-none"}>Thinking…</span>
                                                    </p>
                                                )}
                                            {typeof m.metadata.custom?.error === "string" && (
                                                <p role={"alert"} className={"font-mono text-xs text-red-400/80"}>
                                                    {m.metadata.custom.error}
                                                </p>
                                            )}
                                        </div>
                                    )
                                }
                            </ThreadPrimitive.Messages>
                        </div>
                    </ThreadPrimitive.Viewport>
                    {/* hero overlay — centered greeting + planet, dismissed on first send */}
                    {heroVisible && (
                        <div
                            className={
                                "pointer-events-none absolute inset-0 -mt-4 flex flex-col items-center " +
                                "justify-center gap-8 md:-mt-8 " +
                                heroAnim
                            }
                        >
                            <AsciiSaturn scale={2} sizeClass={"text-[min(9px,2vw)]"} />
                            <h1 className={"text-center font-mono " + (panel ? "text-lg" : "text-2xl md:text-3xl")}>
                                Manage your workflows agentically.
                            </h1>
                        </div>
                    )}
                </div>

                {models?.length === 0 && (
                    <p className={"mx-auto w-full max-w-2xl pb-2 font-mono text-xs text-gray-400"}>
                        <Link href={"/dashboard/settings"} className={"hover:text-foreground"}>
                            Connect a model provider in Settings →
                        </Link>
                    </p>
                )}
                {/* connected, but every list came back empty: most often a bad
                    key (it is not checked on write), so say where to look */}
                {models && models.length > 0 && models.every((p) => p.models.length === 0) && (
                    <p className={"mx-auto w-full max-w-2xl pb-2 font-mono text-xs text-gray-400"}>
                        <Link href={"/dashboard/settings"} className={"hover:text-foreground"}>
                            Couldn&apos;t load models — check your provider key in Settings →
                        </Link>
                    </p>
                )}

                <AgentComposer
                    models={models ?? []}
                    onSend={handleSend}
                    streaming={streaming}
                    onStop={stop}
                    suggest={heroAnim}
                />
            </ThreadPrimitive.Root>
        </AssistantRuntimeProvider>
    );
}
