"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import Field from "@/app/dashboard/field";
import { call, ErrorNote, Loading, useAsync } from "@/lib/ipc";
import type { RegistryEntryRow } from "@/lib/registry";
import SecretForm from "../settings/secretForm";
import {
    buttonClass,
    type ComputerStatus,
    computerHref,
    OnlineDot,
    Overlay,
    SetupConsole,
    statusOf,
    usePoll,
    useSetup,
} from "./shared";

type Availability = { available: boolean; missing: string[] };
// what `list_tailnet_machines` answers: the Linux peers of the user's tailnet
type Machine = { name: string; dns: string; os: string; online: boolean };

// module-level so they are stable for useAsync / usePoll
const loadAvailable = () => call<Availability>("computers_available");
const load = () =>
    Promise.all([call<boolean>("has_tailnet_key"), call<RegistryEntryRow[]>("list_registry")]);
const loadMachines = () =>
    call<Machine[]>("list_tailnet_machines").then((ms) => [...ms].sort((a, b) => Number(b.online) - Number(a.online)));
// every computer's status, by id. Re-lists the rows so it stays a stable
// module-level fn — one cheap query per 10s tick.
const pollAll = async (): Promise<Record<string, ComputerStatus>> => {
    const rows = (await call<RegistryEntryRow[]>("list_registry")).filter((r) => r.kind === "computer");
    return Object.fromEntries(await Promise.all(rows.map(async (r) => [r.id, await statusOf(r.id)])));
};

// pick a machine on the user's tailnet, then one ssh login; submitting hands
// the fields to setup_computer and this dialog gives way to the console
function AddComputer({
    onClose,
    onSubmit,
}: {
    onClose: () => void;
    onSubmit: (title: string, args: Record<string, unknown>) => void;
}) {
    // not live: a data-changed refetch would reset the picker mid-choice
    const { data, error, loading, reload } = useAsync(loadMachines, { live: false });

    return (
        <Overlay label={"Add computer"} onClose={onClose}>
            <div className={"flex items-center gap-3"}>
                <h2 className={"flex-1 font-mono text-xl"}>Add computer</h2>
                <button type={"button"} onClick={reload} className={"font-mono text-sm text-gray-400 hover:text-foreground"}>
                    ↻ Refresh
                </button>
            </div>
            {loading && <Loading what={"Asking your tailnet"} />}
            {error && <ErrorNote error={error} retry={reload} />}
            {data && data.length === 0 && (
                <p className={"font-mono text-sm text-gray-400"}>
                    No Linux machines on your tailnet. Add one to Tailscale, then refresh.
                </p>
            )}
            {data && data.length > 0 && (
                // uncontrolled on purpose: the password is read once from the
                // FormData on submit and never held in React state
                <form
                    onSubmit={(e) => {
                        e.preventDefault();
                        const f = new FormData(e.currentTarget);
                        const dns = String(f.get("dns") ?? "");
                        onSubmit(`Setting up ${dns.split(".")[0]}`, {
                            dns,
                            sshUser: String(f.get("sshUser") ?? "").trim(),
                            password: String(f.get("password") ?? ""),
                        });
                    }}
                    className={"flex flex-col gap-3"}
                >
                    <label className={"flex flex-col gap-1"}>
                        <span className={"font-mono text-xs text-gray-400"}>Machine</span>
                        <select
                            name={"dns"}
                            required
                            className={`rounded-lg border border-foreground/15 bg-background px-3 py-2 font-mono text-sm
                                outline-none transition-colors focus:border-foreground/70`}
                        >
                            {data.map((m) => (
                                <option key={m.dns} value={m.dns} disabled={!m.online}>
                                    {m.name} · {m.os}
                                    {m.online ? "" : " · offline"}
                                </option>
                            ))}
                        </select>
                    </label>
                    <Field label={"SSH user"} name={"sshUser"} required autoComplete={"off"} autoFocus />
                    <Field
                        label={"Password — leave blank if Tailscale SSH lets Saturn in"}
                        name={"password"}
                        type={"password"}
                        autoComplete={"off"}
                    />
                    <p className={"font-mono text-xs text-gray-400"}>
                        Used once for setup and sudo, never stored.
                    </p>
                    <div className={"flex items-center justify-end gap-4"}>
                        <button
                            type={"button"}
                            onClick={onClose}
                            className={"font-mono text-sm text-gray-400 hover:text-foreground"}
                        >
                            Cancel
                        </button>
                        <button type={"submit"} className={buttonClass}>
                            Set up →
                        </button>
                    </div>
                </form>
            )}
        </Overlay>
    );
}

function ComputerList() {
    const { data, error, loading, reload } = useAsync(load);
    const [hasKey, rows] = data ?? [];
    const computers = (rows ?? []).filter((r) => r.kind === "computer");
    const statuses = usePoll(pollAll, 10_000);
    const [adding, setAdding] = useState(false);
    const setup = useSetup();
    // a finished setup added (or updated) a row: show it behind the console
    const ok = setup.run?.done?.ok;
    useEffect(() => {
        if (ok) reload();
    }, [ok, reload]);

    return (
        <>
            {loading && <Loading what={"Loading computers"} />}
            {error && <ErrorNote error={error} retry={reload} />}

            {data && (
                <>
                    <section className={"flex w-full flex-col gap-4 rounded-xl border border-foreground/15 p-4"}>
                        <h2 className={"font-mono text-xl"}>Tailnet</h2>
                        <p className={"font-mono text-sm text-gray-400"}>
                            Use a reusable, ephemeral Tailscale auth key. Keys expire within 90 days.
                        </p>
                        <SecretForm
                            field={"Tailscale auth key"}
                            placeholder={"tskey-auth-…"}
                            isSet={!!hasKey}
                            cmd={"set_tailnet_key"}
                            arg={"key"}
                            onSaved={reload}
                        />
                    </section>

                    {computers.length === 0 && (
                        <p className={"font-mono text-sm text-gray-400"}>No computers yet.</p>
                    )}
                    <ul className={"grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3"}>
                        {computers.map((entry) => (
                            <li key={entry.id}>
                                <Link
                                    href={computerHref(entry.id)}
                                    className={`flex flex-col gap-2 rounded-xl border border-foreground/15 p-4
                                        transition-colors duration-200 hover:border-foreground/40`}
                                >
                                    <span className={"flex items-center gap-2"}>
                                        <OnlineDot status={statuses?.[entry.id]} />
                                        <span aria-hidden>{entry.emoji}</span>
                                        <span className={"min-w-0 flex-1 truncate font-mono text-sm"}>{entry.name}</span>
                                    </span>
                                    <span className={"truncate font-mono text-xs text-gray-400"}>
                                        {entry.computer?.host ?? ""}
                                    </span>
                                </Link>
                            </li>
                        ))}
                    </ul>

                    <button
                        type={"button"}
                        onClick={() => setAdding(true)}
                        disabled={!hasKey}
                        title={hasKey ? undefined : "Save a tailnet auth key first"}
                        className={`self-start rounded-lg border border-dashed border-foreground/30 px-3 py-1.5
                            font-mono text-sm text-gray-400 transition-colors duration-200
                            hover:border-foreground hover:text-foreground disabled:opacity-40`}
                    >
                        + Add computer
                    </button>
                </>
            )}

            {adding && !setup.run && (
                <AddComputer
                    onClose={() => setAdding(false)}
                    onSubmit={(title, args) => {
                        setAdding(false);
                        void setup.start(title, args);
                    }}
                />
            )}
            {setup.run && <SetupConsole run={setup.run} onClose={setup.close} />}
        </>
    );
}

// remote Linux machines on the user's own tailnet that an agent drives
export default function Computers() {
    const avail = useAsync(loadAvailable, { live: false });

    return (
        <div className={"flex flex-col gap-6"}>
            <h1 className={"font-mono text-3xl"}>Computers</h1>
            {avail.loading && <Loading what={"Checking this server"} />}
            {avail.error && <ErrorNote error={avail.error} retry={avail.reload} />}
            {avail.data && !avail.data.available && (
                <p role={"status"} className={"font-mono text-sm text-gray-400"}>
                    Computers are not available on this server. Missing: {avail.data.missing.join(", ")}.
                </p>
            )}
            {avail.data?.available && <ComputerList />}
        </div>
    );
}
