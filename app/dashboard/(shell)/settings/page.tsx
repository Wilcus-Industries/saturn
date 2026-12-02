"use client";

import { useCallback, useEffect, useState } from "react";
import ConfirmButton from "@/app/dashboard/confirmButton";
import EntryModal from "@/app/dashboard/entryModal";
import { Download } from "@/app/dashboard/icons";
import McpLogo from "@/app/dashboard/mcpLogo";
import { Avatar } from "@/app/dashboard/(shell)/agent/sessionSidebar";
import { authClient } from "@/lib/auth-client";
import { call, ErrorNote, Loading, useAsync } from "@/lib/ipc";
import { faviconDomain, type RegistryEntryRow } from "@/lib/registry";
import BuiltinToolsCard from "./builtinToolsCard";
import ConnectButton from "./connectButton";
import CustomProviderModal from "./customProviderModal";
import McpEntryModal from "./mcpEntryModal";
import ProviderModal, { type ProviderStatus } from "./providerModal";
import SecretForm from "./secretForm";

// import a skill from a file instead of pasting one in: the browser reads the
// picked file and sends its name and text — the server never reads a path —
// and the server takes front matter for the name, the body as the instructions.
function ImportSkillButton({ onSaved }: { onSaved: () => void }) {
    const [error, setError] = useState<string | null>(null);

    return (
        <>
            {/* a label over a hidden input, so the trigger keeps the dashed
                button's look and the native picker still opens on click and
                on Enter/Space via the input's own focus */}
            <label
                className={`flex cursor-pointer items-center gap-2 self-start rounded-lg border border-dashed
                    border-foreground/30 px-3 py-1.5 font-mono text-sm text-gray-400
                    transition-colors duration-200 hover:border-foreground hover:text-foreground
                    has-[:focus-visible]:border-foreground has-[:focus-visible]:text-foreground`}
            >
                <Download className={"h-3.5 w-3.5"} />
                Import skill
                <input
                    type={"file"}
                    accept={".md,.markdown,.txt"}
                    className={"sr-only"}
                    onChange={async (e) => {
                        const input = e.currentTarget;
                        const file = input.files?.[0];
                        // cleared so picking the same file again still fires onChange
                        input.value = "";
                        // no file is a cancelled picker, not a failure
                        if (!file) return;
                        setError(null);
                        try {
                            await call("import_skill", { filename: file.name, text: await file.text() });
                        } catch (err) {
                            setError(err instanceof Error ? err.message : "Import failed");
                            return;
                        }
                        onSaved();
                    }}
                />
            </label>
            {error && <p role={"alert"} className={"font-mono text-xs text-red-400"}>{error}</p>}
        </>
    );
}

// Who is signed in, and the way out. Reads better-auth's page-wide session
// store — the same one the sidebar's account row reads, so no second request.
// `id="user"` is what the sidebar's Settings item links to.
function UserSection() {
    const user = authClient.useSession().data?.user;

    return (
        <section
            id={"user"}
            className={"flex w-full scroll-mt-6 flex-col gap-4 rounded-xl border border-foreground/15 p-4"}
        >
            <h2 className={"font-mono text-xl"}>User</h2>

            <div className={"flex items-center gap-3"}>
                <Avatar key={user?.image} src={user?.image} name={user?.name ?? ""} />
                <div className={"flex min-w-0 flex-col"}>
                    <span className={"truncate font-mono text-sm"}>{user?.name}</span>
                    <span className={"truncate font-mono text-xs text-gray-400"}>{user?.email}</span>
                </div>
                <button
                    type={"button"}
                    // a full page load, for the reason the sidebar's own
                    // sign-out gives: no module state may reach the next account
                    onClick={() =>
                        authClient
                            .signOut()
                            // eslint-disable-next-line @next/next/no-location-assign-relative-destination
                            .finally(() => window.location.assign("/login"))
                    }
                    className={
                        "ml-auto shrink-0 cursor-pointer rounded-lg border border-red-400/40 px-3 py-1.5 " +
                        "font-mono text-sm text-red-400 transition-colors hover:bg-red-400/10"
                    }
                >
                    Sign out
                </button>
            </div>
        </section>
    );
}

export default function Settings() {
    const load = useCallback(
        async () =>
            Promise.all([
                call<RegistryEntryRow[]>("list_registry"),
                call<ProviderStatus[]>("provider_status"),
                call<boolean>("has_github_pat"),
            ]),
        [],
    );
    const { data, error, loading, reload } = useAsync(load);

    // ConfirmButton has no error slot of its own, so a failed delete surfaces
    // at the top of the page rather than vanishing
    const [deleteError, setDeleteError] = useState<string | null>(null);
    const remove = useCallback(
        async (id: string) => {
            setDeleteError(null);
            try {
                await call<boolean>("delete_registry_entry", { id });
            } catch (err) {
                setDeleteError(err instanceof Error ? err.message : "Delete failed");
                return;
            }
            reload();
        },
        [reload],
    );

    // app/api/mcp/oauth/callback lands here with `?connected=<entryId>` or
    // `?connect_error=<message>`. Read once, then dropped from the url so a
    // reload does not announce it again.
    const [connect, setConnect] = useState<{ entryId?: string; error?: string } | null>(null);
    useEffect(() => {
        const q = new URLSearchParams(window.location.search);
        const entryId = q.get("connected");
        const error = q.get("connect_error");
        if (entryId === null && error === null) return;
        /* eslint-disable-next-line react-hooks/set-state-in-effect -- the query is only readable in the browser, after mount */
        setConnect(error !== null ? { error: error || "Connection failed" } : { entryId: entryId ?? "" });
        window.history.replaceState(null, "", window.location.pathname);
    }, []);

    const [registry = [], providers = [], patSet = false] = data ?? [];
    const saturn = registry.find((entry) => entry.kind === "saturn");
    const mcpServers = registry.filter((entry) => entry.kind === "mcp");
    const skills = registry.filter((entry) => entry.kind === "skill");
    const customProviders = registry.filter((entry) => entry.kind === "provider");

    return (
        <div className={"flex flex-col gap-6"}>
            <h1 className={"font-mono text-3xl"}>Settings</h1>

            <UserSection />

            {deleteError && <ErrorNote error={deleteError} />}

            {/* the MCP OAuth callback's verdict — the browser left this page to
                sign in, so the connect button that started it is long gone */}
            {connect?.error && <ErrorNote error={connect.error} />}
            {connect?.entryId && data && (
                <p className={"font-mono text-sm text-green-500"} role={"status"}>
                    {registry.find((e) => e.id === connect.entryId)?.name ?? "Server"} connected —
                    tools discovered
                </p>
            )}

            {/* one gate for the whole page: the registry, the provider statuses
                and the PAT are one round of requests that land together, so
                three independent placeholders would just be three pulsing lines */}
            {loading && <Loading what={"Loading settings"} />}
            {error && <ErrorNote error={error} retry={reload} />}

            {data && (
                <>
                    {/* one tile per model provider; greyed means not connected,
                        and clicking it is how you connect */}
                    <section
                        className={"flex w-full flex-col gap-4 rounded-xl border border-foreground/15 p-4"}
                    >
                        <h2 className={"font-mono text-xl"}>Models</h2>

                        <p className={"font-mono text-sm text-gray-400"}>
                            Connect a provider to run models — click a tile for its setup.
                        </p>

                        {/* wrap, don't grid: a grid stretches two tiles across
                            the section's full width, leaving them marooned in
                            their columns. These pack left and wrap like text,
                            which is also what stops the row re-flowing when a
                            third provider lands */}
                        <div className={"flex flex-wrap gap-3"}>
                            {providers.map((provider) => (
                                <ProviderModal
                                    key={provider.id}
                                    provider={provider}
                                    reload={reload}
                                />
                            ))}
                            {/* the user's own, in the order they were added,
                                then the tile that adds another: always last */}
                            {customProviders.map((entry) => (
                                <CustomProviderModal
                                    key={entry.id}
                                    entry={entry}
                                    onSaved={reload}
                                    onDelete={remove}
                                />
                            ))}
                            <CustomProviderModal onSaved={reload} />
                        </div>
                    </section>

                    {/* user registry: entries become nodes in the workflow designer */}
                    <section
                        className={"flex w-full flex-col gap-4 rounded-xl border border-foreground/15 p-4"}
                    >
                        <h2 className={"font-mono text-xl"}>Tools</h2>

                        <p className={"font-mono text-sm text-gray-400"}>
                            What agents can act with — Saturn&apos;s own tools, plus any MCP server
                            you add. Server sign-in happens in your browser; only servers
                            needing a pre-registered OAuth client want a manual auth token.
                        </p>

                        {saturn && <BuiltinToolsCard entry={saturn} onSaved={reload} />}

                        {mcpServers.map((entry) => {
                            const enabledTools = entry.tools.filter((t) => t.enabled).length;
                            return (
                                <div
                                    key={entry.id}
                                    className={"flex flex-col overflow-hidden rounded-xl border border-foreground/15"}
                                >
                                    <div className={"flex items-center gap-3 p-3"}>
                                        <McpLogo
                                            domain={faviconDomain(entry.server_url)}
                                            name={entry.name}
                                            size={32}
                                        />
                                        <div className={"flex min-w-0 flex-col"}>
                                            <span className={"truncate font-mono text-sm"}>
                                                {entry.name}
                                            </span>
                                            <span
                                                className={"truncate font-mono text-xs text-gray-400"}
                                            >
                                                {faviconDomain(entry.server_url)}
                                            </span>
                                        </div>
                                        <div className={"ml-auto flex shrink-0 items-center gap-3"}>
                                            <McpEntryModal entry={entry} onSaved={reload} />
                                            <ConfirmButton onConfirm={() => remove(entry.id)} />
                                        </div>
                                    </div>
                                    <div
                                        className={`flex flex-wrap items-center gap-x-4 gap-y-1 border-t
                                            border-foreground/15 px-3 py-2 font-mono text-xs
                                            text-gray-400`}
                                    >
                                        {entry.has_token && <span>●●● Token set</span>}
                                        {entry.connected && <span>Signed in</span>}
                                        <span>
                                            {enabledTools}/{entry.tools.length} tools
                                        </span>
                                        <ConnectButton
                                            id={entry.id}
                                            label={
                                                entry.has_token || entry.connected
                                                    ? "Discover tools →"
                                                    : "Connect →"
                                            }
                                            onDiscovered={reload}
                                        />
                                    </div>
                                </div>
                            );
                        })}

                        {mcpServers.length === 0 && (
                            <p className={"font-mono text-sm text-gray-400"}>
                                No MCP servers yet — add one for tools beyond the built-ins.
                            </p>
                        )}

                        <McpEntryModal onSaved={reload} />
                    </section>

                    <section
                        className={"flex w-full flex-col gap-4 rounded-xl border border-foreground/15 p-4"}
                    >
                        <h2 className={"font-mono text-xl"}>Skills</h2>

                        {skills.length === 0 && (
                            <p className={"font-mono text-sm text-gray-400"}>No skills yet</p>
                        )}

                        {skills.map((entry) => (
                            <div
                                key={entry.id}
                                className={"flex items-center gap-3 rounded-xl border border-foreground/15 p-3"}
                            >
                                <span className={"text-2xl"}>{entry.emoji}</span>
                                <div className={"flex min-w-0 flex-col"}>
                                    <span className={"truncate font-mono text-sm"}>{entry.name}</span>
                                    {entry.description && (
                                        <span className={"truncate font-mono text-xs text-gray-400"}>
                                            {entry.description}
                                        </span>
                                    )}
                                </div>
                                <div className={"ml-auto flex shrink-0 items-center gap-3"}>
                                    <EntryModal kind={"skill"} entry={entry} onSaved={reload} />
                                    <ConfirmButton onConfirm={() => remove(entry.id)} />
                                </div>
                            </div>
                        ))}

                        <div className={"flex flex-wrap items-center gap-3"}>
                            <EntryModal kind={"skill"} onSaved={reload} />
                            <ImportSkillButton onSaved={reload} />
                        </div>
                    </section>

                    {/* the central GitHub App is gone — one fine-grained read-only
                        PAT, stored write-only per account, covers every github
                        event node */}
                    <section
                        className={"flex w-full flex-col gap-4 rounded-xl border border-foreground/15 p-4"}
                    >
                        <h2 className={"font-mono text-xl"}>GitHub</h2>

                        <p className={"font-mono text-sm text-gray-400"}>
                            Optional — add a personal access token for higher rate limits on GitHub.
                        </p>

                        <SecretForm
                            field={"Fine-grained personal access token (read-only)"}
                            placeholder={"github_pat_…"}
                            isSet={patSet}
                            cmd={"set_github_pat"}
                            onSaved={reload}
                        />
                    </section>

                </>
            )}
        </div>
    );
}
