import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import LoginForm from "./loginForm";

export const metadata: Metadata = { title: "Sign in · Saturn" };

// Server half of the sign-in page: the only two things the form cannot know
// from the browser. headers() makes the page render per request, so whether
// Google is offered follows the server's env, not the build machine's.
export default async function LoginPage() {
    // a REAL session check, not proxy.ts's cookie-presence one: bouncing on a
    // stale cookie would lock its owner out of signing in again
    if (await auth.api.getSession({ headers: await headers() })) redirect("/dashboard/agent");

    // lib/auth.ts registers Google only when both of its credentials are set
    return <LoginForm google={!!auth.options.socialProviders.google} />;
}
