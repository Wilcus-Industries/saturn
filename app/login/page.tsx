import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import LoginForm from "./loginForm";

export const metadata: Metadata = { title: "Sign in · Saturn" };

// Server half of the sign-in page: the only two things the form cannot know
// from the browser. headers() makes the page render per request, so the
// provider booleans follow the server's env, not the build machine's.
export default async function LoginPage() {
    // a REAL session check, not proxy.ts's cookie-presence one: bouncing on a
    // stale cookie would lock its owner out of signing in again
    if (await auth.api.getSession({ headers: await headers() })) redirect("/dashboard/agent");

    // lib/auth.ts registers a social provider only when its credentials are set
    const { socialProviders } = auth.options;
    return <LoginForm google={!!socialProviders.google} github={!!socialProviders.github} />;
}
