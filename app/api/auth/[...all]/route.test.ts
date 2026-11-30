import { expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: { handler: async (req: Request) => new Response(await req.text()) } }));

const { POST } = await import("@/app/api/auth/[...all]/route");

const post = (body: string) =>
    POST(new Request("http://localhost/api/auth/sign-in/email", { method: "POST", body }));

/** No session is needed here, so no stranger may make the server buffer an
 *  arbitrary upload — better-auth gets the body only when it is under the cap. */
it("hands better-auth a small body and refuses a large one", async () => {
    expect(await (await post('{"email":"a@b.c"}')).text()).toBe('{"email":"a@b.c"}');
    expect((await post("x".repeat(65_537))).status).toBe(413);
});
