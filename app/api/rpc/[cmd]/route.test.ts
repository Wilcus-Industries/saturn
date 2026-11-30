import { expect, it, vi } from "vitest";
import { env } from "@/lib/server/env";

vi.mock("@/lib/server/session", () => ({ requireUser: async () => "u-rpc", Unauthorized: class extends Error {} }));
vi.mock("@/lib/server/commands", () => ({ commands: { echo: async (_u: string, args: unknown) => args } }));

const { POST } = await import("@/app/api/rpc/[cmd]/route");

const call = (body: BodyInit) =>
    POST(
        new Request("http://localhost/api/rpc/echo", {
            method: "POST",
            headers: { origin: new URL(env.baseUrl).origin },
            body,
        }),
        { params: Promise.resolve({ cmd: "echo" }) },
    );

/** One process serves every user: a body is read only up to the cap. */
it("refuses a body over the cap and parses one under it", async () => {
    expect(await (await call('{"a":1}')).json()).toEqual({ a: 1 });
    expect((await call("[1]")).status).toBe(400);
    const huge = await call(`{"a":"${"x".repeat(8 << 20)}"}`);
    expect(huge.status).toBe(413);
});
