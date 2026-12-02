"use client";

import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";

// Floating pods, ported from the vault page: every pod is pulled toward the
// centre of the stage and pushed off its neighbours; drag one and fling it, tap
// to open it in place. Positions live in refs and the loop writes `transform`
// directly — React only re-renders when what a pod shows changes.
//
// The stage owns the physics and each pod's frame; the caller's `render(open)`
// supplies what goes inside. A closed pod must hold no interactive element, so
// it can be dragged from anywhere. Under prefers-reduced-motion there is no
// physics at all: the same pods sit in a plain wrapping row and tap still opens.

// `tint` is any CSS colour: it washes in from the pod's top-left corner, as the
// vault's logins do
export type Pod = { key: string; label: string; dashed?: boolean; tint?: string; render: (open: boolean) => ReactNode };
type Body = { x: number; y: number; vx: number; vy: number; w: number; h: number; px?: number; py?: number; fixed?: boolean };
type Drag = { k: string; dx: number; dy: number; sx: number; sy: number; px: number; py: number; moved: boolean };

// a pointer-down on one of these is the control's, not the start of a drag
const INTERACTIVE = "form, a, button, input, textarea, select, [role=group], [role=switch]";
// the open pod's border + glow; the designer's agent pod wears it too
export const LIT =
    "border-foreground! shadow-[0_0_0_1px_var(--foreground),0_0_24px_color-mix(in_srgb,var(--foreground)_15%,transparent)]";
const hue = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % 360;

function collide(a: Body, b: Body) {
    const gap = 14;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const ox = (a.w + b.w) / 2 + gap - Math.abs(dx);
    const oy = (a.h + b.h) / 2 + gap - Math.abs(dy);
    if (ox <= 0 || oy <= 0) return;
    const fa = a.fixed ? 0 : b.fixed ? 1 : 0.5;
    const fb = 1 - fa;
    if (ox / (a.w + b.w) < oy / (a.h + b.h)) {
        const s = Math.sign(dx) || 1;
        a.x -= s * ox * fa;
        b.x += s * ox * fb;
    } else {
        const s = Math.sign(dy) || 1;
        a.y -= s * oy * fa;
        b.y += s * oy * fb;
    }
}

function useMedia(query: string) {
    const [match, setMatch] = useState(false);
    useEffect(() => {
        const m = matchMedia(query);
        const on = () => setMatch(m.matches);
        on();
        m.addEventListener("change", on);
        return () => m.removeEventListener("change", on);
    }, [query]);
    return match;
}

export default function PodStage({
    pods,
    open,
    onOpenChange,
}: {
    pods: Pod[];
    open: string | null;
    onOpenChange: (key: string | null) => void;
}) {
    // phones / a thin window: the open pod goes in a still panel above the stage
    const narrow = useMedia("(max-width:48rem)");
    const still = useMedia("(prefers-reduced-motion: reduce)");

    const stage = useRef<HTMLDivElement>(null);
    const els = useRef(new Map<string, HTMLDivElement>());
    const bodies = useRef(new Map<string, Body>());
    const drag = useRef<Drag | null>(null);
    const raf = useRef(0);
    const calm = useRef(0);
    const resize = useRef<ResizeObserver | null>(null);
    // the loop reads these; synced in the layout effect
    const openRef = useRef(open);
    const stillRef = useRef(still);

    const keys = pods.map((p) => p.key).join(",");

    const step = () => {
        const s = stage.current;
        if (!s) return (raf.current = 0);
        const W = s.clientWidth;
        const H = s.clientHeight;
        const cx = W / 2;
        const cy = H / 2;
        const list = [...bodies.current.entries()];
        let moved = 0;
        for (const [k, n] of list) {
            const e = els.current.get(k);
            if (e) {
                // measured every frame: an open pod's form grows when an error appears
                n.w = e.offsetWidth;
                n.h = e.offsetHeight;
            }
            n.px = n.x;
            n.py = n.y;
            n.fixed = !!drag.current?.moved && drag.current.k === k;
            if (n.fixed) continue;
            // magnet: pull toward the centre; the open pod harder, so it comes to the middle
            const pull = k === openRef.current ? 0.03 : 0.008;
            n.vx = (n.vx + (cx - n.x) * pull) * 0.8;
            n.vy = (n.vy + (cy - n.y) * pull * (W < 600 ? 0.6 : 1)) * 0.8;
            n.x += n.vx;
            n.y += n.vy;
        }
        // ponytail: O(n²) collisions, fine for a few dozen items; a grid if it ever lags
        for (let it = 0; it < 4; it++)
            for (let i = 0; i < list.length; i++)
                for (let j = i + 1; j < list.length; j++) collide(list[i][1], list[j][1]);
        for (const [k, n] of list) {
            n.x = Math.min(Math.max(n.x, n.w / 2 + 6), W - n.w / 2 - 6);
            n.y = Math.min(Math.max(n.y, n.h / 2 + 6), H - n.h / 2 - 6);
            moved += Math.abs(n.x - (n.px ?? n.x)) + Math.abs(n.y - (n.py ?? n.y));
            const e = els.current.get(k);
            if (e) e.style.transform = `translate(${n.x - n.w / 2}px,${n.y - n.h / 2}px)`;
        }
        // judged by real movement: magnet and collisions cancel out at rest
        calm.current = moved < 0.05 * list.length ? calm.current + 1 : 0;
        raf.current = drag.current || calm.current < 20 ? requestAnimationFrame(step) : 0;
    };
    // the stage fills what's left of <main> below it, and grows past that when
    // there are more pods than fit (then <main> scrolls)
    const need = useRef(0);
    const fit = () => {
        const s = stage.current;
        const main = s?.closest("main");
        if (!s || !main || stillRef.current) return;
        const pad = parseFloat(getComputedStyle(main).paddingBottom);
        const rest = main.getBoundingClientRect().bottom - pad - s.getBoundingClientRect().top + main.scrollTop;
        s.style.height = `${Math.max(420, rest, need.current)}px`;
    };
    const kick = () => {
        if (stillRef.current) return;
        calm.current = 0;
        if (!raf.current) raf.current = requestAnimationFrame(step);
    };

    // new pods get a place on a golden-angle spiral (same layout every load);
    // gone pods drop out; the stage grows so many items still fit
    useLayoutEffect(() => {
        openRef.current = open;
        stillRef.current = still;
        const s = stage.current;
        if (!s) return;
        if (still) {
            // reduced motion: stop the loop and hand placement back to the flex row
            cancelAnimationFrame(raf.current);
            raf.current = 0;
            s.style.height = "";
            for (const e of els.current.values()) e.style.transform = "";
            return;
        }
        const live = new Set(keys.split(","));
        for (const k of bodies.current.keys()) if (!live.has(k)) bodies.current.delete(k);
        let area = 0;
        keys.split(",").forEach((k, i) => {
            const e = els.current.get(k);
            if (!e) return;
            const w = e.offsetWidth;
            const h = e.offsetHeight;
            area += (w + 24) * (h + 24);
            if (bodies.current.has(k)) return;
            const a = i * 2.39996;
            const r = 130 + 40 * Math.sqrt(i);
            bodies.current.set(k, {
                x: s.clientWidth / 2 + Math.cos(a) * r * 1.3,
                y: s.clientHeight / 2 + Math.sin(a) * r * 0.75,
                vx: 0,
                vy: 0,
                w,
                h,
            });
        });
        need.current = (area / Math.max(s.clientWidth * 0.75, 1)) * 1.3;
        fit();
        kick();
        // eslint-disable-next-line react-hooks/exhaustive-deps -- kick reads refs only
    }, [keys, open, narrow, still]);

    useEffect(() => {
        const onResize = () => {
            fit();
            kick();
        };
        addEventListener("resize", onResize);
        return () => {
            removeEventListener("resize", onResize);
            cancelAnimationFrame(raf.current);
            raf.current = 0;
            resize.current?.disconnect();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps -- kick reads refs only
    }, []);

    const toggle = (k: string) => onOpenChange(open === k ? null : k);

    const pod = (p: Pod) => {
        const inline = open === p.key && !narrow;
        const h = hue(p.key);
        return (
            <div
                key={p.key}
                ref={(e) => {
                    if (!e) return;
                    els.current.set(p.key, e);
                    // a pod that changes size (a form error, a refetched status) re-wakes the loop
                    (resize.current ??= new ResizeObserver(() => kick())).observe(e);
                    return () => {
                        els.current.delete(p.key);
                        resize.current?.unobserve(e);
                    };
                }}
                // a button's children are presentational to assistive tech, so
                // the open pod — which holds a form — is a group instead
                role={inline ? "group" : "button"}
                tabIndex={inline ? -1 : 0}
                aria-label={p.label}
                aria-expanded={inline ? undefined : open === p.key}
                className={`group ${still ? "relative" : "absolute top-0 left-0 touch-none will-change-transform"} ${
                    inline ? "z-20 cursor-default" : "cursor-pointer active:z-30 motion-safe:cursor-grab motion-safe:active:cursor-grabbing"
                }`}
                onKeyDown={(ev) => {
                    // Escape closes from inside the open pod's form too, and
                    // focus returns to the pod rather than dying with the form
                    if (ev.key === "Escape") {
                        onOpenChange(null);
                        ev.currentTarget.focus();
                        return;
                    }
                    if (ev.target !== ev.currentTarget) return;
                    if (ev.key === "Enter" || ev.key === " ") {
                        ev.preventDefault();
                        toggle(p.key);
                    }
                }}
                {...(still
                    ? {
                          onClick: (ev: React.MouseEvent) => {
                              if (!(ev.target as HTMLElement).closest(INTERACTIVE)) toggle(p.key);
                          },
                      }
                    : {
                          onPointerDown: (ev: React.PointerEvent<HTMLDivElement>) => {
                              if (ev.button || (ev.target as HTMLElement).closest(INTERACTIVE)) return;
                              const n = bodies.current.get(p.key);
                              if (!n) return;
                              drag.current = {
                                  k: p.key,
                                  dx: ev.clientX - n.x,
                                  dy: ev.clientY - n.y,
                                  sx: ev.clientX,
                                  sy: ev.clientY,
                                  px: ev.clientX,
                                  py: ev.clientY,
                                  moved: false,
                              };
                              ev.currentTarget.setPointerCapture(ev.pointerId);
                          },
                          onPointerMove: (ev: React.PointerEvent) => {
                              const d = drag.current;
                              const n = bodies.current.get(p.key);
                              if (!d || d.k !== p.key || !n) return;
                              if (!d.moved && Math.hypot(ev.clientX - d.sx, ev.clientY - d.sy) < 5) return;
                              d.moved = true;
                              n.vx = ev.clientX - d.px; // fling speed
                              n.vy = ev.clientY - d.py;
                              d.px = ev.clientX;
                              d.py = ev.clientY;
                              n.x = ev.clientX - d.dx;
                              n.y = ev.clientY - d.dy;
                              kick();
                          },
                          onPointerUp: () => {
                              const d = drag.current;
                              if (!d || d.k !== p.key) return;
                              drag.current = null;
                              if (d.moved) kick();
                              else toggle(p.key);
                          },
                          onPointerCancel: () => {
                              drag.current = null;
                              kick();
                          },
                      })}
            >
                <div
                    className={`rounded-xl border px-3.5 py-2.5 transition-[border-color,box-shadow] duration-300 ${
                        inline
                            ? "w-[320px] max-w-[calc(100vw-32px)] bg-background"
                            : "pod-orbit max-w-[220px] min-w-[120px] group-active:[animation-play-state:paused]"
                    } ${
                        p.dashed && !inline
                            ? "border-dashed border-foreground/25 bg-transparent text-gray-400 group-hover:border-foreground/40"
                            : "border-foreground/15 bg-background group-hover:border-foreground/30"
                    } ${open === p.key ? LIT : ""}`}
                    style={
                        {
                            "--d": `${20 + (h % 20)}s`,
                            "--o": `-${h % 17}s`,
                            // color-mix, not a hex alpha suffix, so a var(--…) colour works too
                            ...(p.tint && {
                                backgroundImage: `radial-gradient(circle at top left,color-mix(in srgb,${p.tint} 33%,transparent),transparent 70%)`,
                            }),
                        } as React.CSSProperties
                    }
                >
                    {p.render(inline)}
                </div>
            </div>
        );
    };

    const panel = narrow ? pods.find((p) => p.key === open) : undefined;

    return (
        <div className={"flex flex-col gap-4"}>
            {panel && <div className={"rounded-xl border border-foreground/15 px-3.5 py-3"}>{panel.render(true)}</div>}

            {/* breaks out of the shell's max-w-5xl column to <main>'s full width (minus its p-8) */}
            <div
                ref={stage}
                className={`relative left-1/2 w-[calc(100vw-4rem)] -translate-x-1/2 ${
                    still ? "flex flex-wrap items-start justify-center gap-3" : "touch-pan-y overflow-hidden select-none"
                }`}
            >
                {pods.map(pod)}
            </div>
        </div>
    );
}
