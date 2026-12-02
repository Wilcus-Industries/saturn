"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { createPortal } from "react-dom";
import ConfirmButton from "@/app/dashboard/confirmButton";
import { PanelLeft, Pencil, Plus } from "@/app/dashboard/icons";
import { authClient } from "@/lib/auth-client";
import { call } from "@/lib/ipc";
import { getRunning, subscribe } from "../agentChatStore";
import RunGlyph from "./runGlyph";
import type { SessionRow } from "./sessionPicker";

// the store is client-only, so the prerendered HTML has nothing running
const none = () => "";

// remembered across navigations because the page unmounts every time the user
// visits the designer, and re-expanding a rail they collapsed reads as a bug
const KEY = "saturnChatRail";

// The collapsed width, and every leading cell's width, are ONE number. That is
// what makes the collapse a pure reveal: the glyph column is `w-10` open and
// closed, the rail is `w-12` — that `w-10` plus the aside's `px-1` on each side —
// so nothing about a status dot moves while the width animates, only the labels
// to its right come and go. Change GUTTER, the rail width or the aside's padding
// together, or the dots start sliding.
const GUTTER = "flex w-10 shrink-0 items-center justify-center";

// ease-out-quint, the same curve `agent-enter` uses in globals.css: leaves fast,
// lands soft. Deliberately NOT an overshoot curve — a back-out on `width` would
// dip the rail below `w-12` on the way in and clip the glyphs it exists to show.
// box-shadow rides the same curve: it is the aside's ring, which fades out with
// the column so the rail reads as glyphs on the window, not a boxed strip.
const SLIDE =
    "transition-[width,box-shadow] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none";
// labels cross-fade against that slide: out immediately on collapse, in a beat
// late on expand, so the text never appears in a column too narrow to hold it
const FADE = "transition-opacity duration-200 motion-reduce:transition-none";

// the two header buttons — the collapse toggle and the plus — are one shape: a
// gutter cell, so each glyph sits the same distance in from its own edge
const HEAD =
    "flex shrink-0 cursor-pointer items-center rounded-lg py-2 text-gray-400 " +
    "transition-colors hover:bg-foreground/5 hover:text-foreground";

// when a chat was last written to, under its name. Absolute on purpose: a
// relative "2h ago" needs a clock that ticks, and this needs nothing. Built once
// — the sidebar only ever renders in the browser (see the `open` initializer),
// so the locale is the reader's.
const WHEN = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
});

// Chat switcher for the dashboard page: a column down the left of the window,
// every session a row carrying a live glyph for what that chat's agent is doing —
// running, or holding a reply that landed while the user was elsewhere. Neither
// is something the dropdown this replaced could show, since a backgrounded turn
// keeps streaming.
//
// Collapsed it is a rail of nothing but those glyphs. That is the point: the
// green dot exists to be noticed without opening anything, so it has to survive
// the collapse, and a rail is also its own re-open affordance where a fully
// hidden sidebar would need a separate floating button.
//
// A floating card with no tint: it shares the window's background, framed by a
// hairline and held `m-2` off the window's left edge and the bar above. The
// header is the collapse toggle (top left, where Claude and ChatGPT put theirs)
// and, across from it in the top right corner, the plus that starts a chat. The
// plus is a label like any other — it fades with the column and the rail clips
// it — so a new chat is started from the open column only.
//
// Every chat is a card of its own: a hairline tile with its name over when it
// was last written to, a gap between it and the next. The open one is filled and
// its frame is stronger. On the rail the same tiles are squares around a glyph.
// The tile's frame is an inset ring for the reason the aside's is.
//
// The frame is an inset ring, never a real `border`: a border would take 2px
// out of the content box, and the rail's `w-12` is exactly the `w-10` gutter
// plus `px-1` (see GUTTER) — the status dots would clip. `rounded-xl` is the
// rows' `rounded-lg` plus that same `px-1`, so the corners stay concentric.
//
// One markup for both states, never a branch on `open`: the labels fade and the
// width animates, but the rows, their buttons and their glyphs are the same
// elements throughout. Two markups would pop instead of slide.
//
// The last row is who is signed in (`UserRow`, below): their Google picture in
// the gutter cell — so, like a status dot, it is all the rail shows and it never
// moves — with the name and, smaller, the address beside it. It is ruled off
// from the chats because the list above it scrolls, and everything under that
// rule is one button that opens the account menu: it runs edge to edge and down
// to the card's bottom edge (`-mx-1 -mb-2` cancel the aside's padding), not a
// pill inset in the section, and its own `px-1` puts the picture back on the
// gutter. The aside's `overflow-hidden rounded-xl` is what rounds its hover
// tint into the card's bottom corners.
//
// The caller owns the session list and the refetch; this only drives the four
// session commands.
//
// ponytail: overlaps sessionPicker.tsx by the `run` wrapper and the rename input.
// That dropdown is still the designer panel's, where a column does not fit a
// 300px aside; the duplication dies with it if the panel ever changes shape.
export default function SessionSidebar({
    sessions,
    current,
    onPick,
    onChanged,
}: {
    sessions: SessionRow[];
    current: string;
    onPick: (id: string) => void;
    onChanged: () => void;
}) {
    // safe as an initializer, with no <head> script of the kind the deleted shell
    // sidebar needed: the page renders this only once the session fetch has
    // resolved, so it never runs during hydration and cannot mismatch.
    // with no saved choice it starts collapsed on a phone, where the open w-56
    // column left the transcript and composer about 100px
    const [open, setOpen] = useState(
        () => (localStorage.getItem(KEY) ?? (matchMedia("(min-width: 640px)").matches ? "1" : "0")) !== "0",
    );
    const [editing, setEditing] = useState<string | null>(null);
    const [draft, setDraft] = useState("");
    const [err, setErr] = useState("");
    const running = useSyncExternalStore(subscribe, getRunning, none);

    const toggle = () =>
        setOpen((o) => {
            localStorage.setItem(KEY, o ? "0" : "1");
            return !o;
        });

    // the pencil and the double-click open the same inline input
    const edit = (s: SessionRow) => {
        setDraft(s.name);
        setEditing(s.id);
    };

    // a label that is only there when the column is wide enough for it.
    // pointer-events-none matters: a faded-out `delete` is still a click target.
    const label = `${FADE} ${open ? "opacity-100 delay-100" : "pointer-events-none opacity-0"}`;

    // every mutation reports its own failure — a taken name is the common one
    // and the user typed it, so it cannot fail silently
    const run = (p: Promise<unknown>) =>
        void p.then(
            () => {
                setErr("");
                onChanged();
            },
            (e: unknown) => setErr(e instanceof Error ? e.message : String(e)),
        );

    return (
        <aside
            className={
                // overflow-hidden is what the animation needs: mid-slide the
                // labels are wider than the column they sit in
                // no h-full: the row stretches it, which is what lets the
                // margin come out of the height instead of overflowing it
                "m-2 mr-0 flex shrink-0 flex-col gap-0.5 overflow-hidden rounded-xl " +
                "bg-background px-1 py-2 font-mono text-xs " +
                "ring-1 ring-inset " +
                SLIDE +
                (open ? " w-56 ring-foreground/15" : " w-12 ring-transparent")
            }
        >
            <div className={"flex shrink-0 items-center justify-between"}>
                <button
                    type={"button"}
                    aria-expanded={open}
                    aria-label={open ? "Collapse chats" : "Expand chats"}
                    title={open ? "Collapse chats" : "Expand chats"}
                    onClick={toggle}
                    className={HEAD}
                >
                    <span className={GUTTER}>
                        <PanelLeft className={"h-3.5 w-3.5"} />
                    </span>
                </button>

                {/* the chat it makes is "chat N" until its first message, which
                    is when the server has the model title it */}
                <button
                    type={"button"}
                    aria-label={"New chat"}
                    title={"New chat"}
                    // faded out it is still in the tab order, and on the rail
                    // it is clipped away entirely
                    tabIndex={open ? undefined : -1}
                    onClick={() =>
                        run(
                            call<SessionRow>("saturn_create_session", { name: null }).then((s) =>
                                onPick(s.id),
                            ),
                        )
                    }
                    className={`${HEAD} ${label}`}
                >
                    <span className={GUTTER}>
                        <Plus className={"h-3.5 w-3.5"} />
                    </span>
                </button>
            </div>

            <div className={"mt-2 flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto"}>
                {sessions.map((s) => {
                    const active = s.id === current;
                    const busy = running.split(" ").includes(s.id);
                    const when = WHEN.format(s.updatedAt);
                    return (
                        <div
                            key={s.id}
                            className={
                                "flex shrink-0 items-center rounded-lg ring-1 ring-inset " +
                                "transition-colors " +
                                (active
                                    ? "bg-foreground/10 ring-foreground/25"
                                    : "ring-foreground/10 hover:bg-foreground/5 hover:ring-foreground/20")
                            }
                        >
                            {editing === s.id ? (
                                <>
                                    <span className={GUTTER}>
                                        <RunGlyph id={s.id} />
                                    </span>
                                    {/* The same two lines the display button
                                        holds, at the same `py-1.5`, so the list
                                        does not jump on rename: the input IS the
                                        name's line box (`h-4`, no border and no
                                        px — an `outline` is painted outside the
                                        box and costs no layout, where a border
                                        plus padding pushed the name right and
                                        grew the row), and the date stays in
                                        layout but unseen, which is also the
                                        room the outline's offset spills into.
                                        Change a line height here, change it on
                                        the button below. */}
                                    <span className={"flex min-w-0 flex-1 flex-col py-1.5 pr-2"}>
                                        <input
                                            autoFocus
                                            value={draft}
                                            aria-label={"Chat name"}
                                            className={
                                                "h-4 w-full min-w-0 bg-transparent font-mono text-xs " +
                                                "leading-4 outline-1 outline-offset-2 outline-foreground/30"
                                            }
                                            onChange={(e) => setDraft(e.target.value)}
                                            onBlur={() => setEditing(null)}
                                            onKeyDown={(e) => {
                                                if (e.key === "Escape") setEditing(null);
                                                if (e.key !== "Enter") return;
                                                setEditing(null);
                                                run(
                                                    call("saturn_rename_session", {
                                                        id: s.id,
                                                        name: draft,
                                                    }),
                                                );
                                            }}
                                        />
                                        <span aria-hidden className={"invisible text-[10px] leading-3"}>
                                            {when}
                                        </span>
                                    </span>
                                </>
                            ) : (
                                <>
                                    {/* a plain button, not role="tab" — that role
                                        contracts arrow-key navigation, and the
                                        delete beside the name cannot nest inside
                                        another button anyway. The glyph is INSIDE
                                        it, so the rail's 2.5rem cell is the whole
                                        click target when the label is gone. */}
                                    <button
                                        type={"button"}
                                        aria-label={s.name}
                                        title={s.name}
                                        aria-pressed={active}
                                        aria-busy={busy}
                                        onClick={() => onPick(s.id)}
                                        // the mouse shortcut for the pencil
                                        // beside it, which is the keyboard path
                                        onDoubleClick={() => {
                                            if (active) edit(s);
                                        }}
                                        className={
                                            "flex min-w-0 flex-1 cursor-pointer items-center py-1.5 " +
                                            "text-left transition-colors " +
                                            (active ? "" : "text-foreground/70 hover:text-foreground")
                                        }
                                    >
                                        <span className={GUTTER}>
                                            <RunGlyph id={s.id} />
                                        </span>
                                        {/* two lines at fixed leading, still
                                            laid out while faded, so a tile is
                                            one height open and on the rail */}
                                        <span className={`flex min-w-0 flex-1 flex-col ${label}`}>
                                            <span className={"truncate leading-4"}>{s.name}</span>
                                            <span
                                                className={
                                                    "truncate text-[10px] leading-3 text-gray-400"
                                                }
                                            >
                                                {when}
                                            </span>
                                        </span>
                                    </button>

                                    {/* only the open chat offers these — one pair
                                        per row would be a column of nothing but
                                        action glyphs */}
                                    {active && (
                                        <span
                                            className={
                                                `flex shrink-0 items-center gap-2 pr-2 ${label}`
                                            }
                                        >
                                            <button
                                                type={"button"}
                                                aria-label={"Rename"}
                                                title={"Rename"}
                                                onClick={() => edit(s)}
                                                className={
                                                    "cursor-pointer text-gray-400 transition-colors " +
                                                    "hover:text-foreground"
                                                }
                                            >
                                                <Pencil />
                                            </button>
                                            <ConfirmButton
                                                sizeClass={"text-xs"}
                                                onConfirm={() =>
                                                    run(call("saturn_delete_session", { id: s.id }))
                                                }
                                            />
                                        </span>
                                    )}
                                </>
                            )}
                        </div>
                    );
                })}
            </div>

            {/* truncated with the full text on hover, because this has to fit the
                rail as well as the open column */}
            {err && (
                <p role={"alert"} title={err} className={"shrink-0 truncate px-2 py-1 text-red-400"}>
                    {err}
                </p>
            )}

            <UserRow label={label} open={open} />
        </aside>
    );
}

// one entry of the account menu; the rows' own pill, a size up
const ITEM =
    "cursor-pointer rounded-lg px-3 py-2 text-left outline-none transition-colors " +
    "hover:bg-foreground/5 focus-visible:bg-foreground/15";

// Who is signed in, as one button across the bottom of the column, and the
// account menu it opens: settings, and the way out.
//
// The menu is portalled to <body> and placed with `fixed` off the button's own
// rect, because the aside is `overflow-hidden` (its width animation needs that)
// and anything positioned inside it is clipped to the column — to 3rem, on the
// rail. It opens upward, since the row is the last thing in the window, and is
// at least the row's width so it reads as belonging to it. The rect is read
// once, on open; a resize closes the menu rather than chase the row.
//
// Dismissal is the same document-level pointerdown the pickers use, plus
// Escape. role="menu" contracts arrow keys, so the two items take them.
function UserRow({ label, open }: { label: string; open: boolean }) {
    // better-auth keeps one session store per page, so a second reader
    // elsewhere would cost no second request
    const user = authClient.useSession().data?.user;
    const router = useRouter();
    const [menu, setMenu] = useState<{ left: number; bottom: number; minWidth: number } | null>(
        null,
    );
    const triggerRef = useRef<HTMLButtonElement>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    const shown = menu !== null;

    useEffect(() => {
        if (!shown) return;
        const close = () => setMenu(null);
        const onDown = (e: PointerEvent) => {
            const t = e.target as Node;
            // the trigger closes it itself, on the click that follows
            if (triggerRef.current?.contains(t) || menuRef.current?.contains(t)) return;
            close();
        };
        document.addEventListener("pointerdown", onDown);
        window.addEventListener("resize", close);
        return () => {
            document.removeEventListener("pointerdown", onDown);
            window.removeEventListener("resize", close);
        };
    }, [shown]);

    const toggle = () => {
        if (menu || !triggerRef.current) return setMenu(null);
        const r = triggerRef.current.getBoundingClientRect();
        setMenu({
            left: r.left,
            bottom: window.innerHeight - r.top + 6,
            // the rail's row is 2.5rem wide; the menu still needs room for its words
            minWidth: Math.max(r.width, 160),
        });
    };

    return (
        // rendered before the session resolves too, as an empty row: the column
        // must not grow by a row a moment after it appears
        <div
            className={
                "-mx-1 mt-1 -mb-2 shrink-0 border-t transition-colors duration-300 motion-reduce:transition-none " +
                (open ? "border-foreground/15" : "border-transparent")
            }
        >
            <button
                ref={triggerRef}
                type={"button"}
                aria-haspopup={"menu"}
                aria-expanded={shown}
                aria-label={"Account"}
                title={user && `${user.name} · ${user.email}`}
                onClick={toggle}
                className={
                    // no radius and no outline of its own: the section is the
                    // button, clipped by the card, and an outline would be
                    // clipped with it — so keyboard focus tints it instead
                    "flex w-full cursor-pointer items-center px-1 py-3 text-left outline-none " +
                    "transition-colors " +
                    (shown
                        ? "bg-foreground/10"
                        : "hover:bg-foreground/5 focus-visible:bg-foreground/15")
                }
            >
                <span className={GUTTER}>
                    {/* keyed so a picture that failed is retried when the
                        address changes (another account, a refreshed session) */}
                    <Avatar key={user?.image} src={user?.image} name={user?.name ?? ""} />
                </span>
                {/* two lines at fixed leading, still laid out while faded, so
                    the row is one height open and collapsed */}
                <span className={`flex min-w-0 flex-1 flex-col pr-2 ${label}`}>
                    <span className={"truncate leading-4"}>{user?.name}</span>
                    <span className={"truncate text-[10px] leading-3 text-gray-400"}>
                        {user?.email}
                    </span>
                </span>
            </button>

            {menu &&
                createPortal(
                    <div
                        ref={menuRef}
                        role={"menu"}
                        aria-label={"Account"}
                        style={menu}
                        onKeyDown={(e) => {
                            if (e.key === "Escape") {
                                setMenu(null);
                                triggerRef.current?.focus();
                                return;
                            }
                            if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
                            e.preventDefault();
                            const items = [...e.currentTarget.querySelectorAll("button")];
                            const at = items.indexOf(document.activeElement as HTMLButtonElement);
                            const step = e.key === "ArrowDown" ? 1 : -1;
                            items[(at + step + items.length) % items.length].focus();
                        }}
                        className={
                            "fixed z-50 flex flex-col gap-0.5 rounded-xl border border-foreground/15 " +
                            "bg-background p-1 font-mono text-xs " +
                            "shadow-[0_12px_40px_-12px_rgba(0,0,0,0.45)]"
                        }
                    >
                        {/* focus moves into the menu on open: it is portalled to
                            the end of <body>, a long Tab away from its trigger */}
                        <button
                            autoFocus
                            type={"button"}
                            role={"menuitem"}
                            // the User section of the settings page
                            onClick={() => {
                                setMenu(null);
                                router.push("/dashboard/settings#user");
                            }}
                            className={ITEM}
                        >
                            Settings
                        </button>
                        <button
                            type={"button"}
                            role={"menuitem"}
                            // A full page load rather than a router push: the
                            // chat transcript and the open designer live in
                            // module state, and none of it may survive into the
                            // next account. `finally`, so a sign-out that failed
                            // still lands on /login — whose real session check
                            // sends a still-signed-in browser straight back.
                            onClick={() =>
                                authClient
                                    .signOut()
                                    // the rule wants router.push, which is exactly
                                    // what the comment above rules out
                                    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
                                    .finally(() => window.location.assign("/login"))
                            }
                            className={`${ITEM} text-red-400 hover:bg-red-400/10 focus-visible:bg-red-400/20`}
                        >
                            Sign out
                        </button>
                    </div>,
                    document.body,
                )}
        </div>
    );
}

// The account's Google picture, or its initial on a tile when there is none or
// it will not load. `h-6` fits the `w-10` gutter with room to spare. The host it
// loads from has to be in next.config.ts's img-src, or the CSP blocks it and
// every account shows the tile.
export function Avatar({ src, name }: { src?: string | null; name: string }) {
    const [failed, setFailed] = useState(false);

    if (!src || failed) {
        return (
            <span
                aria-hidden
                className={
                    "flex h-6 w-6 items-center justify-center rounded-full bg-foreground/10 " +
                    "text-[10px]"
                }
            >
                {name.charAt(0).toUpperCase()}
            </span>
        );
    }

    return (
        // remote picture; plain <img> since remotePatterns isn't configured
        // for next/image (matches mcpLogo.tsx). alt is empty because the name
        // is in the row beside it. no-referrer: Google's image host can refuse
        // a request that names the page it came from.
        // eslint-disable-next-line @next/next/no-img-element
        <img
            src={src}
            alt={""}
            referrerPolicy={"no-referrer"}
            draggable={false}
            onError={() => setFailed(true)}
            className={"h-6 w-6 rounded-full object-cover"}
        />
    );
}
