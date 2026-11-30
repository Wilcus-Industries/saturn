import { describe, expect, it } from "vitest";
import { emit, subscribe } from "@/lib/server/bus";

describe("bus", () => {
    it("delivers only to the named user's subscribers", () => {
        const a = crypto.randomUUID();
        const b = crypto.randomUUID();
        const got: unknown[] = [];
        const other: unknown[] = [];
        const un = subscribe(a, (name, payload) => got.push([name, payload]));
        const unB = subscribe(b, (name) => other.push(name));
        emit(a, "data-changed", null);
        emit(a, "run-log", { text: "hi" });
        expect(got).toEqual([
            ["data-changed", null],
            ["run-log", { text: "hi" }],
        ]);
        expect(other).toEqual([]);
        un();
        unB();
    });

    it("stops delivering after unsubscribe, and a second unsubscribe is harmless", () => {
        const u = crypto.randomUUID();
        let n = 0;
        const un = subscribe(u, () => n++);
        emit(u, "x", null);
        un();
        un();
        emit(u, "x", null);
        expect(n).toBe(1);
    });

    it("a throwing subscriber neither throws into emit nor starves the others", () => {
        const u = crypto.randomUUID();
        let n = 0;
        const err = console.error;
        console.error = () => {};
        const un1 = subscribe(u, () => {
            throw new Error("closed stream");
        });
        const un2 = subscribe(u, () => n++);
        try {
            expect(() => emit(u, "x", null)).not.toThrow();
        } finally {
            console.error = err;
        }
        expect(n).toBe(1);
        un1();
        un2();
    });

    it("a stale unsubscribe does not drop a newer subscriber", () => {
        const u = crypto.randomUUID();
        let n = 0;
        const stale = subscribe(u, () => {});
        stale();
        const un = subscribe(u, () => n++);
        stale();
        emit(u, "x", null);
        expect(n).toBe(1);
        un();
    });

    it("emitting to a user with no subscribers is a no-op", () => {
        expect(() => emit(crypto.randomUUID(), "x", null)).not.toThrow();
    });
});
