"use client";

import { useState } from "react";
import Spinner from "@/app/dashboard/spinner";
import { call } from "@/lib/ipc";

// pulls tools/list for one MCP server and merges the result into its stored
// allowlist. A server that answers 401 sends the user through OAuth first: the
// command returns `{ authorizeUrl }`, this tab goes there, and
// app/api/mcp/oauth/callback brings it back to settings with the verdict. This
// error only comes back when a *manual* token was the credential that got
// rejected; an OAuth 401 re-authorizes instead.
const TOKEN_REJECTED = "MCP server requires authorization";

export default function ConnectButton({
    id,
    label,
    onDiscovered,
}: {
    id: string;
    label: string;
    onDiscovered: () => void;
}) {
    const [status, setStatus] = useState<{ text: string; bad: boolean } | null>(null);
    const [pending, setPending] = useState(false);

    return (
        <>
            {status && (
                <span
                    className={`font-mono text-xs ${status.bad ? "text-red-400" : "text-green-500"}`}
                    role={status.bad ? "alert" : undefined}
                >
                    {status.text}
                </span>
            )}
            <button
                type={"button"}
                disabled={pending}
                aria-busy={pending}
                className={"ml-auto text-blue-400 hover:text-blue-300"}
                onClick={async () => {
                    setStatus(null);
                    setPending(true);
                    let result: number | { authorizeUrl: string };
                    try {
                        result = await call<number | { authorizeUrl: string }>("discover_mcp_tools", { id });
                    } catch (err) {
                        const raw = err instanceof Error ? err.message : "Connection failed";
                        // an MCP server's error body can be arbitrarily long and
                        // multi-line — collapse and cap so it can't shape the card
                        const msg = raw.replace(/\s+/g, " ").trim().slice(0, 200);
                        setStatus({
                            text:
                                msg === TOKEN_REJECTED
                                    ? `${msg} — the stored auth token was rejected`
                                    : msg,
                            bad: true,
                        });
                        return;
                    } finally {
                        setPending(false);
                    }
                    if (typeof result !== "number") {
                        // the endpoint comes from the MCP server's own metadata:
                        // only an http(s) url may take this tab anywhere — a
                        // javascript: one would run in Saturn's origin
                        if (!/^https?:\/\//i.test(result.authorizeUrl)) {
                            setStatus({ text: "MCP server sent an invalid sign-in address", bad: true });
                            return;
                        }
                        setPending(true); // until the page is gone
                        window.location.assign(result.authorizeUrl);
                        return;
                    }
                    const count = result;
                    setStatus({ text: `${count} tool${count === 1 ? "" : "s"} found`, bad: false });
                    onDiscovered();
                }}
            >
                {pending ? <Spinner /> : label}
            </button>
        </>
    );
}
