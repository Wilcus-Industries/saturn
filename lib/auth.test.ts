import { expect, it, vi } from "vitest";

// GitHub credentials are set on purpose: they must not bring a provider back
vi.stubEnv("GOOGLE_CLIENT_ID", "test-google-client-id");
vi.stubEnv("GOOGLE_CLIENT_SECRET", "test-google-client-secret");
vi.stubEnv("GITHUB_CLIENT_ID", "test-github-client-id");
vi.stubEnv("GITHUB_CLIENT_SECRET", "test-github-client-secret");

const { auth } = await import("@/lib/auth");

const post = (path: string, body: object) =>
    auth.handler(
        new Request(`http://localhost:3000/api/auth/${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: "http://localhost:3000" },
            body: JSON.stringify(body),
        }),
    );

/** Google is the only way in: no other provider is registered, and the
 *  email + password endpoints refuse rather than create or open an account. */
it("offers Google and refuses every other way in", async () => {
    expect(Object.keys(auth.options.socialProviders)).toEqual(["google"]);

    const email = `auth-test-${Date.now()}@example.invalid`;
    const password = "correct horse battery staple";
    expect((await post("sign-up/email", { email, password, name: "nobody" })).ok).toBe(false);
    expect((await post("sign-in/email", { email, password })).ok).toBe(false);

    const github = await post("sign-in/social", { provider: "github", callbackURL: "/" });
    expect(github.ok).toBe(false);

    // the one that works hands back Google's consent URL, carrying our client id
    const google = await post("sign-in/social", { provider: "google", callbackURL: "/" });
    expect(google.ok).toBe(true);
    const { url } = (await google.json()) as { url: string };
    expect(new URL(url).hostname).toBe("accounts.google.com");
    expect(new URL(url).searchParams.get("client_id")).toBe("test-google-client-id");
});
