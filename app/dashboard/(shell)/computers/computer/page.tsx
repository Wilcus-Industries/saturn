"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import ConfirmButton from "@/app/dashboard/confirmButton";
import EmojiGrid from "@/app/dashboard/emojiGrid";
import Field from "@/app/dashboard/field";
import { call, ErrorNote, Loading, useAsync } from "@/lib/ipc";
import {
    COMPUTER_SESSION_RE,
    type ComputerConfig,
    type ComputerLimits,
    DEFAULT_COMPUTER_SESSION,
    MAX_COMPUTER_LIMITS,
    MAX_COMPUTER_SESSIONS,
    type RegistryEntryRow,
} from "@/lib/registry";
import { buttonClass, OnlineDot, SetupConsole, statusOf, usePoll, useSetup } from "../shared";

// module-level so it is stable for useAsync
const load = () => call<RegistryEntryRow[]>("list_registry");
const heading = "font-mono text-xs uppercase tracking-wider text-gray-400";
// HTML's pattern attribute is anchored already
const SESSION_PATTERN = COMPUTER_SESSION_RE.source.replace(/^\^|\$$/g, "");
const LIMITS: { key: keyof ComputerLimits; label: string }[] = [
    { key: "rounds", label: "Rounds per task" },
    { key: "turns", label: "Model turns per round" },
    { key: "taskMinutes", label: "Minutes per task" },
    { key: "commandSeconds", label: "Seconds per command" },
    { key: "outputKb", label: "Command output (KB)" },
];
const JPEG = "data:image/jpeg;base64,";

// one session's live screen, polled every 1.5s while this is mounted and the
// tab is visible (usePoll). The caller mounts it only while the computer is online.
function Screen({ id, session }: { id: string; session: string }) {
    const frame = usePoll(
        useCallback(
            () =>
                call<string>("computer_screen", { id, session }).then(
                    (src) => ({ src: src.startsWith(JPEG) ? src : "", error: "" }),
                    (err: unknown) => ({ src: "", error: err instanceof Error ? err.message : String(err) }),
                ),
            [id, session],
        ),
        1500,
    );
    if (frame?.src)
        return (
            // eslint-disable-next-line @next/next/no-img-element -- a data: frame, nothing to optimize
            <img
                src={frame.src}
                alt={`Screen of session ${session}`}
                className={"aspect-[8/5] w-full rounded-lg border border-foreground/15 object-contain"}
            />
        );
    return (
        <div
            className={`flex aspect-[8/5] w-full items-center justify-center rounded-lg border border-foreground/15
                font-mono text-xs text-gray-400`}
        >
            {frame?.error || "No frame yet"}
        </div>
    );
}

// name, emoji, note, capabilities, sessions and limits — saved together by
// save_computer. Keyed on the row, so a background refetch never clobbers what
// is being typed; only the session list is state (rows come and go).
function ConfigForm({ entry, config, onSaved }: { entry: RegistryEntryRow; config: ComputerConfig; onSaved: () => void }) {
    const [sessions, setSessions] = useState(config.sessions.length ? config.sessions : [DEFAULT_COMPUTER_SESSION]);
    const [state, setState] = useState<{ saving?: boolean; saved?: boolean; error?: string }>({});

    const addSession = () =>
        setSessions((s) => {
            let n = s.length + 1;
            while (s.includes(`session-${n}`)) n++;
            return [...s, `session-${n}`];
        });

    return (
        <form
            onSubmit={async (e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                setState({ saving: true });
                try {
                    await call("save_computer", {
                        id: entry.id,
                        name: String(f.get("name") ?? "").trim(),
                        emoji: String(f.get("emoji") ?? ""),
                        description: String(f.get("description") ?? ""),
                        sessions,
                        screen: f.get("screen") === "on",
                        shell: f.get("shell") === "on",
                        limits: Object.fromEntries(LIMITS.map(({ key }) => [key, Number(f.get(key))])),
                    });
                } catch (err) {
                    setState({ error: err instanceof Error ? err.message : "Save failed" });
                    return;
                }
                setState({ saved: true });
                onSaved();
            }}
            className={"flex max-w-xl flex-col gap-4"}
        >
            <Field label={"Name"} name={"name"} required defaultValue={entry.name} />
            <div className={"flex flex-col gap-1"}>
                <span className={"font-mono text-xs text-gray-400"}>Emoji</span>
                <EmojiGrid initial={entry.emoji || "🖥️"} />
            </div>
            <Field label={"Note"} name={"description"} rows={2} defaultValue={entry.description} />

            <label className={"flex items-center gap-2 font-mono text-sm"}>
                <input type={"checkbox"} name={"screen"} defaultChecked={config.screen} />
                Screen — the agent can see and drive the browser
            </label>
            <div className={"flex flex-col gap-1"}>
                <label className={"flex items-center gap-2 font-mono text-sm"}>
                    <input type={"checkbox"} name={"shell"} defaultChecked={config.shell} aria-describedby={"shell-warning"} />
                    Shell — the agent can run commands
                </label>
                <p id={"shell-warning"} className={"pl-6 font-mono text-xs text-amber-600 dark:text-amber-400"}>
                    Commands run on this computer as the &ldquo;saturn&rdquo; user.
                </p>
            </div>

            <fieldset className={"flex flex-col gap-2"}>
                <legend className={"mb-1 font-mono text-xs text-gray-400"}>
                    Sessions — each runs one task at a time (lowercase letters, digits, dashes)
                </legend>
                {sessions.map((s, i) => (
                    <div key={i} className={"flex items-center gap-2"}>
                        <input
                            aria-label={`Session ${i + 1} name`}
                            required
                            pattern={SESSION_PATTERN}
                            maxLength={24}
                            value={s}
                            onChange={(e) =>
                                setSessions((x) => x.map((v, j) => (j === i ? e.target.value.toLowerCase() : v)))
                            }
                            className={`min-w-0 flex-1 rounded-lg border border-foreground/15 bg-background px-3 py-2
                                font-mono text-sm outline-none transition-colors focus:border-foreground/70`}
                        />
                        <button
                            type={"button"}
                            aria-label={`Remove session ${s}`}
                            title={"Remove"}
                            disabled={sessions.length <= 1}
                            onClick={() => setSessions((x) => x.filter((_, j) => j !== i))}
                            className={"px-2 font-mono text-sm text-gray-400 hover:text-red-500 disabled:opacity-40"}
                        >
                            ×
                        </button>
                    </div>
                ))}
                <button
                    type={"button"}
                    onClick={addSession}
                    disabled={sessions.length >= MAX_COMPUTER_SESSIONS}
                    className={"self-start font-mono text-sm text-gray-400 hover:text-foreground disabled:opacity-40"}
                >
                    + Add session
                </button>
            </fieldset>

            <fieldset className={"grid grid-cols-1 gap-3 sm:grid-cols-2"}>
                <legend className={"mb-1 font-mono text-xs text-gray-400"}>Limits</legend>
                {LIMITS.map(({ key, label }) => (
                    <Field
                        key={key}
                        label={`${label} (max ${MAX_COMPUTER_LIMITS[key]})`}
                        name={key}
                        type={"number"}
                        required
                        min={1}
                        max={MAX_COMPUTER_LIMITS[key]}
                        step={1}
                        defaultValue={config.limits[key]}
                    />
                ))}
            </fieldset>

            <div className={"flex items-center gap-3"}>
                <button type={"submit"} disabled={state.saving} aria-busy={state.saving} className={buttonClass}>
                    {state.saving ? "Saving…" : "Save →"}
                </button>
                <span aria-live={"polite"} className={"font-mono text-xs text-green-600 dark:text-green-400"}>
                    {state.saved ? "Saved" : ""}
                </span>
                {state.error && (
                    <span role={"alert"} className={"font-mono text-xs text-red-500"}>
                        {state.error}
                    </span>
                )}
            </div>
        </form>
    );
}

function Computer() {
    const id = useSearchParams().get("id") ?? "";
    const router = useRouter();
    const { data, error, loading, reload } = useAsync(load);
    const status = usePoll(
        useCallback(() => statusOf(id), [id]),
        5000,
    );
    const setup = useSetup();
    const [session, setSession] = useState("");
    // the danger zone's last outcome: a reset that answered, or why it failed
    const [notice, setNotice] = useState<{ text: string; error: boolean }>();
    // a re-run setup rewrote the row (sshUser, token): show it behind the console
    const ok = setup.run?.done?.ok;
    useEffect(() => {
        if (ok) reload();
    }, [ok, reload]);

    const entry = data?.find((r) => r.id === id && r.kind === "computer");
    const config = entry?.computer;
    const sessions = config?.sessions ?? [];
    const shown = sessions.includes(session) ? session : (sessions[0] ?? "");
    const live = status?.sessions.find((s) => s.name === shown);

    return (
        <div className={"flex flex-col gap-6"}>
            <Link
                href={"/dashboard/computers"}
                className={`font-mono text-sm text-gray-400 underline underline-offset-4
                    transition-colors duration-200 hover:text-foreground`}
            >
                ← Computers
            </Link>

            {loading && <Loading what={"Loading computer"} />}
            {error && <ErrorNote error={error} retry={reload} />}
            {data && !(entry && config) && <p className={"font-mono text-sm text-gray-400"}>No such computer</p>}

            {entry && config && (
                <>
                    <div className={"flex flex-wrap items-center gap-3"}>
                        <OnlineDot status={status} />
                        <h1 className={"font-mono text-3xl break-words"}>
                            {entry.emoji} {entry.name}
                        </h1>
                        <span className={"font-mono text-sm text-gray-400"}>{config.host}</span>
                    </div>

                    <section className={"flex flex-col gap-3"}>
                        <h2 className={heading}>Screen</h2>
                        <label className={"flex items-center gap-2 font-mono text-sm"}>
                            <span className={"text-xs text-gray-400"}>Session</span>
                            <select
                                value={shown}
                                onChange={(e) => setSession(e.target.value)}
                                className={`rounded-lg border border-foreground/15 bg-background px-2 py-1 font-mono text-sm
                                    outline-none focus:border-foreground/70`}
                            >
                                {sessions.map((s) => (
                                    <option key={s} value={s}>
                                        {s}
                                    </option>
                                ))}
                            </select>
                            <span className={"text-xs text-gray-400"}>
                                {!status ? "checking…" : !status.online ? "offline" : live?.busy ? "busy" : live?.running ? "idle" : "stopped"}
                            </span>
                        </label>
                        {status?.online && shown ? (
                            <Screen key={shown} id={id} session={shown} />
                        ) : (
                            <div
                                className={`flex aspect-[8/5] w-full items-center justify-center rounded-lg border
                                    border-foreground/15 font-mono text-xs text-gray-400`}
                            >
                                {status ? "Offline" : "Checking…"}
                            </div>
                        )}
                    </section>

                    <section className={"flex flex-col gap-3"}>
                        <h2 className={heading}>Settings</h2>
                        <ConfigForm key={entry.id} entry={entry} config={config} onSaved={reload} />
                    </section>

                    <section className={"flex flex-col gap-3"}>
                        <h2 className={heading}>Setup</h2>
                        <p className={"font-mono text-xs text-gray-400"}>
                            Runs setup again over SSH: upgrades the daemon and mints a new token.
                        </p>
                        {/* uncontrolled: the password is read once on submit, never kept */}
                        <form
                            onSubmit={(e) => {
                                e.preventDefault();
                                const f = new FormData(e.currentTarget);
                                const args = {
                                    id,
                                    dns: config.host,
                                    sshUser: String(f.get("sshUser") ?? "").trim(),
                                    password: String(f.get("password") ?? ""),
                                };
                                e.currentTarget.reset();
                                void setup.start(`Setting up ${entry.name}`, args);
                            }}
                            className={"flex max-w-xl flex-col gap-3"}
                        >
                            <Field label={"SSH user"} name={"sshUser"} required autoComplete={"off"} defaultValue={config.sshUser} />
                            <Field
                                label={"Password — leave blank if Tailscale SSH lets Saturn in"}
                                name={"password"}
                                type={"password"}
                                autoComplete={"off"}
                            />
                            <button type={"submit"} className={`${buttonClass} self-start`}>
                                Run setup again
                            </button>
                        </form>
                    </section>

                    <section className={"flex flex-col gap-3 rounded-xl border border-red-500/30 p-4"}>
                        <h2 className={heading}>Danger zone</h2>
                        {notice?.error && <ErrorNote error={notice.text} />}
                        {notice && !notice.error && (
                            <p role={"status"} className={"font-mono text-sm text-green-600 dark:text-green-400"}>
                                {notice.text}
                            </p>
                        )}
                        <div className={"flex flex-wrap items-center gap-3 font-mono text-sm"}>
                            <span className={"min-w-0 flex-1 text-gray-400"}>
                                Reset — wipes every session&rsquo;s browser profile and restarts the displays.
                            </span>
                            <ConfirmButton
                                label={"Reset"}
                                onConfirm={async () => {
                                    setNotice(undefined);
                                    await call("reset_computer", { id }).then(
                                        () => setNotice({ text: "Reset done", error: false }),
                                        (err: unknown) =>
                                            setNotice({ text: err instanceof Error ? err.message : "Reset failed", error: true }),
                                    );
                                }}
                            />
                        </div>
                        <div className={"flex flex-wrap items-center gap-3 font-mono text-sm"}>
                            <span className={"min-w-0 flex-1 text-gray-400"}>
                                Delete — tells the computer to wipe and disable itself, then forgets it here.
                            </span>
                            <ConfirmButton
                                onConfirm={async () => {
                                    // a row already gone resolves too; the list shows the truth
                                    await call("delete_registry_entry", { id }).catch(() => {});
                                    router.push("/dashboard/computers");
                                }}
                            />
                        </div>
                    </section>

                    {setup.run && <SetupConsole run={setup.run} onClose={setup.close} />}
                </>
            )}
        </div>
    );
}

export default function ComputerPage() {
    return (
        <Suspense fallback={<Loading what={"Loading computer"} />}>
            <Computer />
        </Suspense>
    );
}
