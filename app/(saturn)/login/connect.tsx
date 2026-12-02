"use client";

import { useState } from "react";
import Link from "next/link";
import { authClient } from "@/lib/auth-client";
import McpLogo from "@/app/dashboard/mcpLogo";
import PageTransition from "../pageTransition";

const HOME = "/dashboard/agent";

// Google is the only way in (lib/auth.ts), so the page is one button — or, when
// the server has no Google credentials, the reason there is none.
export default function Connect({ google }: { google: boolean }) {
    const [pending, setPending] = useState(false);
    const [error, setError] = useState<string | null>(null);

    async function signInWithGoogle() {
        setPending(true);
        setError(null);
        try {
            // better-auth resolves with { error } instead of throwing; on success
            // the browser leaves for Google, so only failures reach the reset
            const { error } = await authClient.signIn.social({ provider: "google", callbackURL: HOME });
            if (error) {
                setError(error.message || error.statusText || "Sign-in failed.");
                setPending(false);
            }
        } catch {
            setError("Sign-in failed.");
            setPending(false);
        }
    }

    return (
        <PageTransition>
            <div className={"absolute top-5 left-5 right-5 z-10 pl-3 flex flex-col gap-3"}>
                <h1 className={"text-5xl font-mono"}>Connect</h1>
                <p className={"w-full max-w-100 font-sans"}>
                    Choose an account to continue.
                </p>
                <p className={"w-full max-w-100 font-sans"}>
                    If you already have a Saturn account associated with the provider you
                    will be signed in.
                </p>
                <p className={"w-full max-w-100 font-sans"}>
                    Otherwise your account will be created.
                </p>
                <p className={"w-full max-w-100 font-sans"}>
                    Please, contact Lucas for support <a
                        href={"mailto:lucas.marta0799@gmail.com"}
                        className={"text-blue-400"}>
                    here</a> if needed.
                </p>
                {google ? (
                    <button className={`w-full max-w-100 p-2 flex items-center gap-3
                                        bg-background border-foreground border
                                        hover:bg-foreground hover:text-background
                                        transition-colors duration-200
                                        disabled:opacity-50 disabled:hover:bg-background
                                        disabled:hover:text-foreground`}
                            type={"button"}
                            onClick={signInWithGoogle}
                            disabled={pending}>
                        <McpLogo domain={"google.com"} name={"Google"} size={16} />
                        <span>{pending ? "Connecting..." : "Continue with Google"}</span>
                    </button>
                ) : (
                    <p role={"alert"} className={"w-full max-w-100 font-mono text-xs text-red-400"}>
                        Sign-in is not configured: this server needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.
                    </p>
                )}
                {error && (
                    <p role={"alert"} className={"w-full max-w-100 font-mono text-xs text-red-400"}>
                        {error}
                    </p>
                )}
                <Link href={"/"} transitionTypes={["nav-back"]} className={"text-blue-400 font-sans"}>
                    Back
                </Link>
            </div>
        </PageTransition>
    );
}
