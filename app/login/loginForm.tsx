"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { authClient } from "@/lib/auth-client";
import ActionButton from "@/app/dashboard/actionButton";
import AsciiSaturn from "@/app/dashboard/asciiSaturn";
import Field from "@/app/dashboard/field";
import McpLogo from "@/app/dashboard/mcpLogo";

const HOME = "/dashboard/agent";

// Email + password in both directions, plus a social button for each provider
// the server has configured. Chrome is the modal panel's (modalShell.tsx), so
// the page reads as one of the app's own dialogs; motion is the agent hero's
// `agent-enter`, which globals.css drops under prefers-reduced-motion.
export default function LoginForm({ google, github }: { google: boolean; github: boolean }) {
    const router = useRouter();
    const [signUp, setSignUp] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // better-auth resolves with { error } rather than throwing
    const fail = (e: { message?: string; statusText: string }) => setError(e.message || e.statusText);

    const submit = async (fd: FormData) => {
        setError(null);
        const email = String(fd.get("email"));
        const password = String(fd.get("password"));
        const { error } = signUp
            ? await authClient.signUp.email({ email, password, name: String(fd.get("name")) })
            : await authClient.signIn.email({ email, password });
        if (error) return fail(error);
        router.replace(HOME);
    };

    // on success the browser leaves for the provider, so only a failure returns
    const social = async (provider: "google" | "github") => {
        setError(null);
        const { error } = await authClient.signIn.social({ provider, callbackURL: HOME });
        if (error) fail(error);
    };

    const secondary =
        "flex items-center justify-center gap-2 rounded-full border border-foreground/15 px-4 py-2 " +
        "font-mono text-sm transition-colors duration-200 hover:border-foreground/40";

    return (
        <main className={"flex flex-1 flex-col items-center justify-center gap-6 p-4"}>
            <div className={"agent-enter"}>
                <AsciiSaturn scale={2} sizeClass={"text-[min(9px,2vw)]"} />
            </div>

            <div
                className={
                    "agent-enter-late w-full max-w-md rounded-2xl border border-foreground/10 bg-background p-6 " +
                    "shadow-[0_24px_60px_-20px_rgba(0,0,0,0.5)]"
                }
            >
                <form action={submit} className={"flex flex-col gap-4"}>
                    <h1 className={"font-mono text-xl"}>{signUp ? "Create account" : "Sign in"}</h1>

                    {signUp && <Field label={"name"} name={"name"} autoComplete={"name"} required />}
                    <Field label={"email"} name={"email"} type={"email"} autoComplete={"email"} required autoFocus />
                    <Field
                        label={"password"}
                        name={"password"}
                        type={"password"}
                        autoComplete={signUp ? "new-password" : "current-password"}
                        required
                    />

                    {error && (
                        <p role={"alert"} className={"font-mono text-xs text-red-400"}>
                            {error}
                        </p>
                    )}

                    <div className={"flex items-center justify-between gap-4"}>
                        <button
                            type={"button"}
                            onClick={() => {
                                setSignUp(!signUp);
                                setError(null);
                            }}
                            className={"font-mono text-xs text-gray-400 transition-colors hover:text-foreground"}
                        >
                            {signUp ? "have an account? sign in" : "new here? create an account"}
                        </button>
                        <ActionButton
                            className={`rounded-full border border-foreground px-4 py-2
                                font-mono text-sm transition-colors duration-200
                                hover:bg-foreground hover:text-background`}
                        >
                            {signUp ? "Create account" : "Sign in"}
                        </ActionButton>
                    </div>
                </form>

                {(google || github) && (
                    <div className={"mt-4 flex flex-col gap-2 border-t border-foreground/10 pt-4"}>
                        {google && (
                            <button type={"button"} onClick={() => social("google")} className={secondary}>
                                <McpLogo domain={"google.com"} name={"Google"} size={16} />
                                Continue with Google
                            </button>
                        )}
                        {github && (
                            <button type={"button"} onClick={() => social("github")} className={secondary}>
                                <McpLogo domain={"github.com"} name={"GitHub"} size={16} />
                                Continue with GitHub
                            </button>
                        )}
                    </div>
                )}
            </div>
        </main>
    );
}
