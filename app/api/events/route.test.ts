import { afterEach, expect, it, vi } from "vitest";
import { emit } from "@/lib/server/bus";

const session = vi.hoisted(() => ({ current: null as { user: { id: string } } | null }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: async () => session.current } } }));
vi.mock("@/lib/server/session", () => ({ requireUser: async () => "u-events", Unauthorized: class extends Error {} }));

const { GET } = await import("@/app/api/events/route");

afterEach(() => {
    vi.useRealTimers();
});

/** A stream opened while signed in must end once the session is gone — signing
 *  out elsewhere cannot leave it receiving the user's chats and run output. */
it("closes an open stream on the first beat after its session ends", async () => {
    vi.useFakeTimers();
    session.current = { user: { id: "u-events" } };
    const res = await GET(new Request("http://localhost/api/events"));
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    expect(dec.decode((await reader.read()).value)).toBe(": open\n\n");

    // still signed in: the beat keeps it open and events flow
    await vi.advanceTimersByTimeAsync(25_000);
    expect(dec.decode((await reader.read()).value)).toBe(": ping\n\n");
    emit("u-events", "data-changed", null);
    expect(dec.decode((await reader.read()).value)).toContain("data-changed");

    // signed out: the next beat ends it, and nothing reaches it afterwards
    session.current = null;
    await vi.advanceTimersByTimeAsync(25_000);
    expect(dec.decode((await reader.read()).value)).toBe(": ping\n\n");
    emit("u-events", "data-changed", null);
    expect((await reader.read()).done).toBe(true);
});
