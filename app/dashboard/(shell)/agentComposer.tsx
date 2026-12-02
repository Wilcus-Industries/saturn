"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ANTHROPIC_MODEL_PREFIX, CUSTOM_MODEL_PREFIX, DEFAULT_MODEL } from "@/lib/agent";
import { customSlug } from "@/lib/registry";
import { ArrowUp, ChevronDown, Stop } from "@/app/dashboard/icons";
import ModelLogo from "@/app/dashboard/(shell)/workflows/designer/modelLogo";
import { getDraft, getSessionId, setDraft, subscribe } from "./agentChatStore";
// type-only import — compile-erased, safe in a client component
import type { ProviderModels } from "@/app/dashboard/(shell)/workflows/designer/designer";

// shown when no provider is connected, or OpenRouter is connected and every
// fetch degraded to [] — the selector still renders (the chat says why above).
// Never for an Anthropic-only account: these are OpenRouter slugs it cannot run
// (`showFallback`).
const FALLBACK_MODELS: ProviderModels[] = [
    {
        provider: "openrouter",
        label: "OpenRouter",
        models: [
            { id: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet 4.5", outputModalities: ["text"], supportsReasoning: true },
            { id: "anthropic/claude-opus-4.1", name: "Claude Opus 4.1", outputModalities: ["text"], supportsReasoning: true },
            { id: "openai/gpt-5", name: "GPT-5", outputModalities: ["text"], supportsReasoning: true },
            { id: "google/gemini-2.5-pro", name: "Gemini 2.5 Pro", outputModalities: ["text"], supportsReasoning: true },
        ],
    },
];

const DEFAULT_EFFORT = "medium";
const MAX_LISTED = 120;

// empty-chat starters — authoring a graph, and scheduling. They prefill the box
// rather than send: the first is worth a read before it runs, and the second
// names a schedule the user will want to change.
const SUGGESTIONS = [
    "Create a Discord bot workflow that connects Saturn Agent to a Discord bot",
    "Build a workflow that runs every morning and sends me a summary",
];

// mirrors the agent node's reasoning select (executeAgentTurn allowlist)
const REASONING_LEVELS = ["off", "low", "medium", "high"] as const;

// last pick, remembered across reloads and the dashboard ⇄ designer handoff.
// localStorage, not a cookie: no server render needs it. Read back in
// a mount effect rather than a <head> script — the composer already enters on a
// 120ms delay (.agent-enter-late), so the one-frame swap is invisible, and head
// scripts are for things that would shift layout.
const remember = (name: string, value: string) => {
    localStorage.setItem(name, value);
};

// OpenRouter names read "Author: Model" — the trigger chip drops the author
// (the logo already says who made it); list rows keep the full name. Only for
// display names: a raw slug goes through slugLabel instead, because an
// Anthropic slug's own colon ("anthropic:claude-…") would read as an author.
// Colon AND space: a bare colon belongs to an id (a custom provider's
// "llama3:8b" is listed under its own id).
const shortName = (name: string) => name.replace(/^[^:]+:\s+/, "");

// a slug shown as-is when no listed model matches it: the Anthropic prefix
// comes off exactly once (the logo says who made it), a custom provider's slug
// shows its model id; any other slug is shown whole, as before
const slugLabel = (slug: string) =>
    slug.startsWith(ANTHROPIC_MODEL_PREFIX)
        ? slug.slice(ANTHROPIC_MODEL_PREFIX.length)
        : (customSlug(slug)?.model ?? slug);

// a custom provider's section id as list_models sends it: `custom:<entry uuid>`
const isCustom = (provider: string) => provider.startsWith(CUSTOM_MODEL_PREFIX);

// what the chat actually runs on. The pick starts as DEFAULT_MODEL (an
// OpenRouter slug) or whatever localStorage remembered, and neither may be
// reachable: an Anthropic-only account, or a provider disconnected since.
// Once the connected providers have listed at least one model and the pick is
// in none of them, fall back to a listed model — the first Sonnet, else the
// first row — so the trigger, the effort picker and the send all agree on a
// model that can run. While the list is loading, or with nothing connected,
// `models` holds no rows and the pick stands unchanged (the chat already says
// "connect a model provider"). The pick also stands when its own provider is
// connected but listed nothing (its catalogue fetch failed): the model may
// well run, and swapping in the other provider's model would send the chat to
// another provider on another key. Never written back: only an explicit pick
// is remembered, so reconnecting a provider brings the old pick back.
export const effectiveModel = (models: ProviderModels[], picked: string): string => {
    const rows = models.flatMap((p) => p.models);
    if (rows.length === 0 || rows.some((m) => m.id === picked)) return picked;
    const custom = customSlug(picked);
    const own = custom
        ? CUSTOM_MODEL_PREFIX + custom.id
        : picked.startsWith(ANTHROPIC_MODEL_PREFIX)
          ? "anthropic"
          : "openrouter";
    if (models.some((p) => p.provider === own && p.models.length === 0)) return picked;
    return (rows.find((m) => m.id.includes("sonnet")) ?? rows[0]).id;
};

// whether the picker lists FALLBACK_MODELS: only when nothing listed a row,
// and only for no providers at all or an OpenRouter connection — an
// Anthropic-only account whose list failed gets an empty picker instead
export const showFallback = (models: ProviderModels[]): boolean =>
    !models.some((p) => p.models.length > 0) &&
    (models.length === 0 || models.some((p) => p.provider === "openrouter"));

// composer for the Agent chat — owns the model + reasoning selectors and hands
// the message text up via onSend; the parent (agentChat.tsx) owns the transcript
export default function AgentComposer({
    models,
    onSend,
    streaming,
    onStop,
    suggest,
}: {
    models: ProviderModels[];
    onSend: (text: string, model: string, reasoning: string) => void;
    streaming: boolean;
    onStop: () => void;
    // the starter box's animation class, or "" for don't render it. A className
    // rather than a boolean so the chips ride the hero's own entrance and exit —
    // a click only prefills, so they outlive it and leave with the planet on the
    // first real send instead of popping out a beat early.
    suggest?: string;
}) {
    // the textarea owns the value while mounted; the store keeps the copy that
    // outlives this mount, per session — a route change unmounts the whole
    // composer and switching chats has to swap drafts, not merge them
    const [value, setValue] = useState(getDraft);
    const [model, setModel] = useState(DEFAULT_MODEL);
    const [reasoning, setReasoning] = useState<string>(DEFAULT_EFFORT);
    const [open, setOpen] = useState(false);
    const [effortOpen, setEffortOpen] = useState(false);
    const [q, setQ] = useState("");
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const pickersRef = useRef<HTMLDivElement>(null);

    // read from the store rather than taken as a prop — agentChat.tsx does not
    // carry the id, and both of its mount points already share this module state
    const sessionId = useSyncExternalStore(subscribe, getSessionId, () => "");

    // swap in the new chat's draft
    useEffect(() => {
        /* eslint-disable-next-line react-hooks/set-state-in-effect -- the draft belongs to a session id that is only known after mount */
        setValue(getDraft());
    }, [sessionId]);

    // the saved pick. Deliberately a mount effect rather than a lazy useState
    // initializer: this page is also rendered on the server, so reading
    // localStorage during the first render would either crash that render or
    // hydrate against different HTML. It lands one frame late, underneath the
    // composer's own 120ms .agent-enter-late entrance, so nothing is visible.
    useEffect(() => {
        /* eslint-disable react-hooks/set-state-in-effect -- see above: a client-only value that cannot be read during render */
        const savedModel = localStorage.getItem("agentModel");
        if (savedModel) setModel(savedModel);
        const savedEffort = localStorage.getItem("agentEffort");
        if (savedEffort) setReasoning(savedEffort);
        /* eslint-enable react-hooks/set-state-in-effect */
    }, []);

    // outside-click dismissal via document listener — a fixed backdrop div
    // gets trapped under the hero's entrance-animation stacking context
    useEffect(() => {
        if (!open && !effortOpen) return;
        const onDown = (e: PointerEvent) => {
            if (pickersRef.current && !pickersRef.current.contains(e.target as Node)) {
                setOpen(false);
                setQ("");
                setEffortOpen(false);
            }
        };
        document.addEventListener("pointerdown", onDown);
        return () => document.removeEventListener("pointerdown", onDown);
    }, [open, effortOpen]);

    const all = showFallback(models) ? FALLBACK_MODELS : models;
    // `model` is the pick; `current` is what is shown and sent (effectiveModel)
    const current = useMemo(() => effectiveModel(models, model), [models, model]);
    const selected = useMemo(
        () => all.flatMap((p) => p.models).find((m) => m.id === current),
        [all, current],
    );

    // search and the MAX_LISTED cut both run PER PROVIDER. A group that matches
    // nothing is dropped, so no bare heading ever renders. The exception is a
    // custom provider that listed no models at all (`typed`): its heading
    // stays, over a row that runs whatever id is in the search box.
    const listed = useMemo(() => {
        const needle = q.trim().toLowerCase();
        const hits = all.map((p) => ({
            provider: p.provider,
            typed: isCustom(p.provider) && p.models.length === 0,
            label: p.label,
            rows: needle
                ? p.models.filter(
                      (m) =>
                          m.id.toLowerCase().includes(needle) ||
                          m.name.toLowerCase().includes(needle),
                  )
                : p.models,
        }));
        return {
            groups: hits
                .map((g) => ({ ...g, rows: g.rows.slice(0, MAX_LISTED) }))
                .filter((g) => g.rows.length > 0 || g.typed),
            more: hits.reduce((n, g) => n + Math.max(0, g.rows.length - MAX_LISTED), 0),
        };
    }, [all, q]);

    const empty = value.trim() === "";

    // grow with the content. Driven off `value` rather than onInput so a draft
    // restored on mount or on a chat switch gets its height too, instead of
    // arriving as a one-row box with a scrollbar.
    const resize = useCallback(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.style.height = "auto";
        if (value !== "") el.style.height = `${el.scrollHeight}px`;
    }, [value]);
    useEffect(resize, [resize]);

    function submit() {
        if (empty || streaming) return;
        onSend(value.trim(), current, reasoning);
        write("");
    }

    // the box and the store move together — the store copy is the one that
    // survives this component being unmounted by a route change
    function write(next: string) {
        setValue(next);
        setDraft(next);
    }

    function pick(id: string) {
        setModel(id);
        remember("agentModel", id);
        setOpen(false);
        setQ("");
    }

    // the drag scrub calls this on every pointermove — skip the no-op so a
    // single drag writes one entry per stop crossed, not one per frame
    function chooseEffort(next: string) {
        if (next === reasoning) return;
        setReasoning(next);
        remember("agentEffort", next);
    }

    // dot centers as track fractions — every dot centered in its flex-1 cell
    const anchors = REASONING_LEVELS.map((_, i, a) => (i + 0.5) / a.length);

    function effortFromPointer(e: React.PointerEvent<HTMLDivElement>) {
        const rect = e.currentTarget.getBoundingClientRect();
        const t = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
        let best = 0;
        anchors.forEach((a, i) => {
            if (Math.abs(t - a) < Math.abs(t - anchors[best])) best = i;
        });
        chooseEffort(REASONING_LEVELS[best]);
    }

    return (
        <form
            className={"agent-enter-late mx-auto flex w-full max-w-2xl flex-col gap-2 pb-2"}
            onSubmit={(e) => {
                e.preventDefault();
                submit();
            }}
        >
            {/* starter prompts — an empty chat only. Clicking one fills the box
                and focuses it; the send is still the user's. */}
            {suggest && (
                <div className={"flex flex-col gap-1.5 " + suggest}>
                    {SUGGESTIONS.map((s) => (
                        <button
                            key={s}
                            type={"button"}
                            title={s}
                            onClick={() => {
                                write(s);
                                textareaRef.current?.focus();
                            }}
                            className={
                                "group flex cursor-pointer items-center gap-2 rounded-xl border " +
                                "border-foreground/10 px-3 py-2.5 text-left text-[13px] " +
                                "text-gray-400 transition-colors duration-200 " +
                                "hover:bg-foreground/5 hover:text-foreground"
                            }
                        >
                            <span className={"min-w-0 flex-1 truncate"}>{s}</span>
                            <span
                                aria-hidden
                                className={
                                    "shrink-0 opacity-0 transition-opacity duration-200 " +
                                    "group-hover:opacity-100"
                                }
                            >
                                →
                            </span>
                        </button>
                    ))}
                </div>
            )}

            {/* one rounded box: the text on top, the pickers and send along its
                bottom edge. Not overflow-hidden — the pickers' popovers open
                upward out of it. */}
            <div
                className={
                    "flex flex-col gap-1 rounded-2xl border border-foreground/10 " +
                    "bg-foreground/[0.03] p-2 transition-[border-color,box-shadow] " +
                    "focus-within:border-foreground/40 " +
                    "focus-within:shadow-[0_8px_30px_-12px_rgba(0,0,0,0.35)]"
                }
            >
                <textarea
                    ref={textareaRef}
                    rows={1}
                    value={value}
                    placeholder={"Message Saturn Agent…"}
                    aria-label={"Message Saturn Agent"}
                    className={
                        "max-h-40 w-full resize-none overflow-y-auto bg-transparent px-2 py-1.5 " +
                        "text-[15px] outline-none placeholder:text-gray-400"
                    }
                    onChange={(e) => write(e.target.value)}
                    onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                            e.preventDefault();
                            submit();
                        }
                    }}
                />

                <div ref={pickersRef} className={"relative flex items-center gap-1"}>
                    <button
                        type={"button"}
                        aria-haspopup={"listbox"}
                        aria-expanded={open}
                        title={current}
                        onClick={() => {
                            setOpen((o) => !o);
                            setEffortOpen(false);
                        }}
                        className={
                            "flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 font-mono " +
                            "text-xs text-gray-400 transition-colors hover:bg-foreground/5 hover:text-foreground " +
                            (open ? "text-foreground" : "")
                        }
                    >
                        <span className={"max-w-48 truncate"}>{selected ? shortName(selected.name) : slugLabel(current)}</span>
                        <span className={"shrink-0 overflow-hidden rounded-full"}>
                            <ModelLogo slug={current} name={selected?.name ?? current} size={16} />
                        </span>
                        <ChevronDown
                            aria-hidden
                            className={`h-2.5 w-2.5 transition-transform ${open ? "rotate-180" : ""}`}
                        />
                    </button>

                    {open && (
                        <>
                            <div
                                role={"listbox"}
                                aria-label={"Model"}
                                className={
                                    "absolute bottom-full left-0 z-20 mb-2 flex max-h-72 w-72 " +
                                    "flex-col overflow-hidden rounded-xl border border-foreground/10 " +
                                    "bg-background " +
                                    "shadow-[0_12px_40px_-12px_rgba(0,0,0,0.45)]"
                                }
                            >
                                <input
                                    autoFocus
                                    value={q}
                                    placeholder={"Search models…"}
                                    aria-label={"Search models"}
                                    className={
                                        "border-b border-foreground/10 bg-transparent px-3 py-2.5 font-mono " +
                                        "text-xs outline-none placeholder:text-gray-400 " +
                                        "focus:border-foreground/40"
                                    }
                                    spellCheck={false}
                                    autoComplete={"off"}
                                    onChange={(e) => setQ(e.target.value)}
                                    onKeyDown={(e) => {
                                        if (e.key === "Escape") setOpen(false);
                                    }}
                                />
                                <div className={"overflow-y-auto p-1"}>
                                    {/* one role="group" per provider: a listbox may
                                        own groups, and the heading itself stays out
                                        of the option flow (aria-hidden — the group's
                                        aria-label is what a reader announces) */}
                                    {listed.groups.map((g) => (
                                        <div key={g.provider} role={"group"} aria-label={g.label}>
                                            <h2
                                                aria-hidden
                                                className={
                                                    "px-2 pb-1 pt-2 font-mono text-[10px] uppercase " +
                                                    "tracking-wider text-gray-400"
                                                }
                                            >
                                                {g.label}
                                            </h2>
                                            {g.rows.map((m) => (
                                                <button
                                                    key={m.id}
                                                    type={"button"}
                                                    role={"option"}
                                                    aria-selected={m.id === current}
                                                    title={m.id}
                                                    onClick={() => pick(m.id)}
                                                    className={
                                                        "flex w-full cursor-pointer items-center gap-2 rounded-lg " +
                                                        "px-2 py-1.5 text-left font-mono text-xs transition-colors " +
                                                        "hover:bg-foreground/10 " +
                                                        (m.id === current ? "bg-foreground/10" : "")
                                                    }
                                                >
                                                    <span className={"min-w-0 flex-1 truncate"}>
                                                        {m.name}
                                                    </span>
                                                    <span
                                                        className={"shrink-0 overflow-hidden rounded-full"}
                                                    >
                                                        <ModelLogo slug={m.id} name={m.name} size={16} />
                                                    </span>
                                                </button>
                                            ))}
                                            {/* no list to pick from: the search
                                                box doubles as the id field. The
                                                charset is the server's MODEL_ID */}
                                            {g.typed &&
                                                (/^[\w.:/-]+$/.test(q.trim()) ? (
                                                    <button
                                                        type={"button"}
                                                        role={"option"}
                                                        aria-selected={false}
                                                        onClick={() => pick(`${g.provider}:${q.trim()}`)}
                                                        className={
                                                            "w-full cursor-pointer truncate rounded-lg px-2 py-1.5 " +
                                                            "text-left font-mono text-xs transition-colors " +
                                                            "hover:bg-foreground/10"
                                                        }
                                                    >
                                                        Use “{q.trim()}”
                                                    </button>
                                                ) : (
                                                    <p className={"px-2 py-1.5 font-mono text-xs text-gray-400"}>
                                                        Couldn’t load models — type a model id above
                                                    </p>
                                                ))}
                                        </div>
                                    ))}
                                    {listed.groups.length === 0 && (
                                        <p className={"p-2 font-mono text-xs text-gray-400"}>
                                            {q.trim() ? <>No models match “{q}”</> : "Couldn’t load models"}
                                        </p>
                                    )}
                                    {listed.more > 0 && (
                                        <p className={"p-2 font-mono text-xs text-gray-400"}>
                                            {listed.more} more — refine the search
                                        </p>
                                    )}
                                </div>
                            </div>
                        </>
                    )}

                    {selected?.supportsReasoning && (
                        <div className={"relative inline-flex items-center"}>
                            <button
                                type={"button"}
                                aria-haspopup={"dialog"}
                                aria-expanded={effortOpen}
                                aria-label={`Reasoning effort: ${reasoning}`}
                                onClick={() => {
                                    setEffortOpen((o) => !o);
                                    setOpen(false);
                                }}
                                className={
                                    "flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 font-mono " +
                                    "text-xs text-gray-400 transition-colors hover:bg-foreground/5 hover:text-foreground " +
                                    (effortOpen ? "text-foreground" : "")
                                }
                            >
                                <span className={"capitalize"}>{reasoning}</span>
                                <ChevronDown
                                    aria-hidden
                                    className={`h-2.5 w-2.5 transition-transform ${effortOpen ? "rotate-180" : ""}`}
                                />
                            </button>

                            {effortOpen && (
                                <>
                                    <div
                                        role={"dialog"}
                                        aria-label={"Reasoning effort"}
                                        className={
                                            "absolute bottom-full left-0 z-20 mb-2 w-52 rounded-xl border " +
                                            "border-foreground/10 bg-background p-3 " +
                                            "shadow-[0_12px_40px_-12px_rgba(0,0,0,0.45)]"
                                        }
                                        onKeyDown={(e) => {
                                            if (e.key === "Escape") setEffortOpen(false);
                                        }}
                                    >
                                        <p className={"font-mono text-xs"}>
                                            <span className={"text-gray-400"}>Effort</span> {reasoning}
                                        </p>
                                        <div
                                            className={
                                                "mt-3 flex justify-between font-mono text-[10px] text-gray-400"
                                            }
                                        >
                                            <span>Faster</span>
                                            <span>Smarter</span>
                                        </div>
                                        {/* stop buttons carry click + keyboard; the container adds
                                            pointer-drag scrubbing (capture rides the down target) */}
                                        <div
                                            className={"relative mt-1.5 flex h-6 touch-none items-center"}
                                            onPointerDown={(e) => {
                                                // capture keeps the scrub alive when the pointer
                                                // leaves the track; invalid ids must not kill the tap
                                                try {
                                                    e.currentTarget.setPointerCapture(e.pointerId);
                                                } catch {}
                                                effortFromPointer(e);
                                            }}
                                            onPointerMove={(e) => {
                                                if (e.buttons & 1) effortFromPointer(e);
                                            }}
                                        >
                                            <div
                                                aria-hidden
                                                className={"absolute inset-x-0 h-4 rounded-full bg-foreground/10"}
                                            />
                                            {REASONING_LEVELS.map((r) => {
                                                const active = r === reasoning;
                                                return (
                                                    <button
                                                        key={r}
                                                        type={"button"}
                                                        title={r}
                                                        aria-label={`Effort: ${r}`}
                                                        aria-pressed={active}
                                                        onClick={() => chooseEffort(r)}
                                                        className={
                                                            "relative flex h-6 flex-1 cursor-pointer " +
                                                            "items-center justify-center"
                                                        }
                                                    >
                                                        <span
                                                            aria-hidden
                                                            className={
                                                                "rounded-full transition-[width,height,background-color] " +
                                                                "motion-reduce:transition-none " +
                                                                (active
                                                                    ? "h-4 w-3 bg-foreground/80"
                                                                    : "h-1.5 w-1.5 bg-foreground/30")
                                                            }
                                                        />
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    </div>
                                </>
                            )}
                        </div>
                    )}

                    {/* nothing else in the row grows: this spacer is what holds
                        the send button at the far right */}
                    <span aria-hidden className={"ml-auto"} />
                    {streaming ? (
                        <button
                            type={"button"}
                            onClick={onStop}
                            aria-label={"Stop generating"}
                            className={
                                "shrink-0 cursor-pointer rounded-full bg-foreground p-2 text-xs " +
                                "text-background transition-opacity hover:opacity-80"
                            }
                        >
                            <Stop />
                        </button>
                    ) : (
                        <button
                            type={"submit"}
                            disabled={empty}
                            aria-label={"Send message"}
                            className={
                                "shrink-0 cursor-pointer rounded-full bg-foreground p-2 text-xs " +
                                "text-background transition-opacity hover:opacity-80 " +
                                "disabled:cursor-default disabled:opacity-25"
                            }
                        >
                            <ArrowUp />
                        </button>
                    )}
                </div>
            </div>

        </form>
    );
}
