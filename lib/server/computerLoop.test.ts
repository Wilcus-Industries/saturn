// use_computer's inner loop, end to end through the real OpenRouter client:
// the daemon is computer.ts's test seam, the model a stubbed fetch, so what is
// asserted is the exact request body the provider would receive.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_COMPUTER_LIMITS, type ComputerConfig } from "@/lib/registry";
import { seam } from "@/lib/server/computer";
import { useComputer } from "@/lib/server/computerLoop";
import type { ModelCred } from "@/lib/server/models";
import { OPENROUTER } from "@/lib/server/providers";

const row = vi.hoisted(() => ({ current: null as unknown }));
// no importOriginal: the real registry pulls saturn -> runner -> computerLoop,
// which would then bind the unmocked computerRow
vi.mock("@/lib/server/registry", () => ({
    computerRow: async () => row.current,
    saveComputer: async () => "",
}));

const U = "uuuuuuuu-uuuu-4uuu-8uuu-uuuuuuuuuuuu";
const PC = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const cred = (model = "vis/model"): ModelCred => ({ provider: OPENROUTER, model, key: "k" });
const config = (over: Partial<ComputerConfig> = {}): ComputerConfig => ({
    host: "pi.tail.ts.net",
    port: 443,
    sessions: ["main", "work"],
    screen: true,
    shell: true,
    sshUser: "me",
    limits: DEFAULT_COMPUTER_LIMITS,
    ...over,
});

type Body = { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] };
let bodies: Body[];
let daemon: { path: string; body?: unknown }[];
/** one model reply per call, in order; a function may stall or fail */
let replies: (object | (() => Promise<Response>))[];

const call = (name: string, args: object, id = "c1") => ({
    choices: [{ message: { content: "", tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] } }],
});
const answer = (text: string) => ({ choices: [{ message: { content: text } }] });

beforeEach(() => {
    bodies = [];
    daemon = [];
    replies = [];
    row.current = { name: "pi", config: config() };
    seam.daemon = async (_id, _method, path, body) => {
        daemon.push({ path, body });
        return path.startsWith("/screen") ? Buffer.from("JPEG") : { ok: true, output: "clicked" };
    };
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/models")) {
            return Response.json({
                data: [
                    { id: "vis/model", architecture: { input_modalities: ["text", "image"] } },
                    { id: "blind/model", architecture: { input_modalities: ["text"] } },
                ],
            });
        }
        expect(url).toBe(OPENROUTER.chatUrl);
        bodies.push(JSON.parse(String(init?.body)));
        const next = replies.shift();
        if (typeof next === "function") return next();
        return Response.json(next ?? answer("(no reply scripted)"));
    });
});

afterEach(() => {
    seam.daemon = null;
    vi.unstubAllGlobals();
});

const images = (b: Body) =>
    b.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => p.type === "image_url");
const toolNames = (b: Body) => (b.tools ?? []).map((t) => t.function.name);

describe("useComputer", () => {
    it("sends the newest screen only, acts through the daemon and returns only the final text", async () => {
        replies = [call("left_click", { x: 1, y: 2 }), answer("The title is Example")];
        const out = await useComputer(U, PC, { task: "read the title" }, cred(), null);
        expect(out).toBe("The title is Example");

        expect(images(bodies[0])).toEqual([{ type: "image_url", image_url: { url: "data:image/jpeg;base64,SlBFRw==" } }]);
        // the second turn re-sends the transcript, but still exactly one image
        expect(bodies[1].messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "user"]);
        expect(images(bodies[1])).toHaveLength(1);
        expect(bodies[1].messages[3]).toMatchObject({ role: "tool", content: "clicked" });
        expect(daemon).toEqual([
            { path: "/screen?session=main", body: undefined },
            { path: "/act", body: { session: "main", action: "left_click", args: { x: 1, y: 2 } } },
            { path: "/screen?session=main", body: undefined },
        ]);
    });

    it("offers run_command only with shell on, and passes the row's limits to the daemon", async () => {
        row.current = { name: "pi", config: config({ shell: false }) };
        await useComputer(U, PC, { task: "t" }, cred(), null);
        expect(toolNames(bodies[0])).toContain("left_click");
        expect(toolNames(bodies[0])).not.toContain("run_command");

        bodies = [];
        daemon = [];
        row.current = { name: "pi", config: config({ screen: false }) };
        replies = [call("run_command", { command: "uname" }), answer("Linux")];
        expect(await useComputer(U, PC, { task: "t", session: "work" }, cred("blind/model"), null)).toBe("Linux");
        expect(toolNames(bodies[0])).toEqual(["run_command"]);
        // screen off: no screenshot and no image anywhere, so a blind model is fine
        expect(bodies.flatMap(images)).toEqual([]);
        expect(daemon).toEqual([
            {
                path: "/act",
                body: { session: "work", action: "run_command", args: { command: "uname", timeoutSeconds: 60, outputKb: 16 } },
            },
        ]);
    });

    it("refuses a blind model with the screen on, an unknown session, and both capabilities off", async () => {
        await expect(useComputer(U, PC, { task: "t" }, cred("blind/model"), null)).rejects.toThrow(
            'model "blind/model" cannot read images',
        );
        await expect(useComputer(U, PC, { task: "t", session: "nope" }, cred(), null)).rejects.toThrow('no session "nope"');
        row.current = { name: "pi", config: config({ screen: false, shell: false }) };
        await expect(useComputer(U, PC, { task: "t" }, cred(), null)).rejects.toThrow("both screen and shell turned off");
        expect(bodies).toEqual([]);
    });

    it("runs one task per session, and frees the session after a failure", async () => {
        let release!: () => void;
        replies = [() => new Promise<Response>((ok) => (release = () => ok(Response.json(answer("first")))))];
        const first = useComputer(U, PC, { task: "t" }, cred(), null);
        await vi.waitFor(() => expect(bodies).toHaveLength(1));
        await expect(useComputer(U, PC, { task: "t" }, cred(), null)).rejects.toThrow('session "main" on "pi" is busy');
        // another session of the same computer is free
        replies = [answer("other")];
        expect(await useComputer(U, PC, { task: "t", session: "work" }, cred(), null)).toBe("other");
        release();
        expect(await first).toBe("first");

        replies = [async () => Response.json({ error: { message: "overloaded" } }, { status: 503 })];
        await expect(useComputer(U, PC, { task: "t" }, cred(), null)).rejects.toThrow("overloaded");
        replies = [answer("again")];
        expect(await useComputer(U, PC, { task: "t" }, cred(), null)).toBe("again");
    });

    it("throws at the turn cap, and feeds a daemon error back to the model", async () => {
        row.current = { name: "pi", config: config({ limits: { ...DEFAULT_COMPUTER_LIMITS, rounds: 1, turns: 2 } }) };
        seam.daemon = async (_id, _m, path) => {
            if (path.startsWith("/screen")) return Buffer.from("JPEG");
            throw new Error("xdotool failed");
        };
        replies = [call("wait", { seconds: 1 }), call("wait", { seconds: 1 }), answer("never")];
        await expect(useComputer(U, PC, { task: "t" }, cred(), null)).rejects.toThrow("turn limit (1 rounds × 2 turns)");
        expect(bodies).toHaveLength(2);
        expect(bodies[1].messages[3]).toMatchObject({ role: "tool", content: "Error: xdotool failed" });
    });

    it("stops on the run's abort signal", async () => {
        const stop = new AbortController();
        stop.abort();
        await expect(useComputer(U, PC, { task: "t" }, cred(), stop.signal)).rejects.toThrow("run stopped");
    });
});
