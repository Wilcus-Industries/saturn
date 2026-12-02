"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { createPortal } from "react-dom";
import { authClient } from "@/lib/auth-client";

// one entry of the account menu
const ITEM =
    "cursor-pointer rounded-lg px-3 py-2 text-left outline-none transition-colors " +
    "hover:bg-foreground/5 focus-visible:bg-foreground/15";

// Who is signed in, as their picture at the right end of the top bar, and the
// account menu it opens: settings, and the way out. It lived at the foot of the
// chat sidebar until 2026-12-02, which made sign-out reachable from one page.
//
// The menu is portalled to <body> and placed with `fixed` off the button's own
// rect, opening downward with its right edge on the picture's. The rect is read
// once, on open; a resize closes the menu rather than chase the button.
//
// Dismissal is the same document-level pointerdown the pickers use, plus
// Escape. role="menu" contracts arrow keys, so the two items take them.
export default function UserMenu() {
    // better-auth keeps one session store per page, so a second reader
    // elsewhere costs no second request
    const user = authClient.useSession().data?.user;
    const router = useRouter();
    const [menu, setMenu] = useState<{ right: number; top: number } | null>(null);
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
        setMenu({ right: window.innerWidth - r.right, top: r.bottom + 6 });
    };

    return (
        <>
            {/* rendered before the session resolves too, as an empty tile: the
                bar must not gain a control a moment after it appears */}
            <button
                ref={triggerRef}
                type={"button"}
                aria-haspopup={"menu"}
                aria-expanded={shown}
                aria-label={"Account"}
                title={user && `${user.name} · ${user.email}`}
                onClick={toggle}
                className={
                    "ml-auto flex shrink-0 cursor-pointer rounded-full outline-none transition-shadow " +
                    "focus-visible:ring-2 focus-visible:ring-foreground/60 " +
                    (shown ? "ring-2 ring-foreground/30" : "hover:ring-2 hover:ring-foreground/15")
                }
            >
                {/* keyed so a picture that failed is retried when the address
                    changes (another account, a refreshed session) */}
                <Avatar key={user?.image} src={user?.image} name={user?.name ?? ""} />
            </button>

            {menu &&
                createPortal(
                    <div
                        ref={menuRef}
                        role={"menu"}
                        aria-label={"Account"}
                        style={{ ...menu, minWidth: 160 }}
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
        </>
    );
}

// The account's Google picture, or its initial on a tile when there is none or
// it will not load. The host it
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
        // is the button's title and label. no-referrer: Google's image host can refuse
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
