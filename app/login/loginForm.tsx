"use client";

import { useState } from "react";
import { authClient } from "@/lib/auth-client";
import AsciiSaturn from "@/app/dashboard/asciiSaturn";
import McpLogo from "@/app/dashboard/mcpLogo";

const HOME = "/dashboard/agent";

// Google is the only way in (lib/auth.ts), so the page is one button — or, when
// the server has no Google credentials, the reason there is none. Chrome is the
// modal panel's (modalShell.tsx), so the page reads as one of the app's own
// dialogs; motion is the agent hero's `agent-enter`, which globals.css drops
// under prefers-reduced-motion.
export default function LoginForm({ google }: { google: boolean }) {
    const [error, setError] = useState<string | null>(null);

    // better-auth resolves with { error } rather than throwing; on success the
    // browser leaves for Google, so only a failure returns
    const signIn = async () => {
        setError(null);
        const { error } = await authClient.signIn.social({ provider: "google", callbackURL: HOME });
        if (error) setError(error.message || error.statusText);
    };

    return (
        <main className={"flex flex-1 flex-col items-center justify-center gap-6 p-4"}>
            <div className={"agent-enter"}>
                <AsciiSaturn scale={2} sizeClass={"text-[min(9px,2vw)]"} />
            </div>

            <div
                className={
                    "agent-enter-late flex w-full max-w-md flex-col gap-4 rounded-2xl border border-foreground/10 " +
                    "bg-background p-6 shadow-[0_24px_60px_-20px_rgba(0,0,0,0.5)]"
                }
            >
                <h1 className={"font-mono text-xl"}>Sign in</h1>

                {google ? (
                    <button
                        type={"button"}
                        onClick={signIn}
                        autoFocus
                        className={
                            "flex items-center justify-center gap-2 rounded-full border border-foreground/15 " +
                            "px-4 py-2 font-mono text-sm transition-colors duration-200 hover:border-foreground/40"
                        }
                    >
                        <McpLogo domain={"google.com"} name={"Google"} size={16} />
                        Continue with Google
                    </button>
                ) : (
                    <p role={"alert"} className={"font-mono text-xs text-red-400"}>
                        Sign-in is not configured: this server needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.
                    </p>
                )}

                {error && (
                    <p role={"alert"} className={"font-mono text-xs text-red-400"}>
                        {error}
                    </p>
                )}
            </div>
        </main>
    );
}
