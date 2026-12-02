"use client";

import Link from "next/link";
import { useState } from "react";
import ActionButton from "@/app/dashboard/actionButton";
import ConfirmButton from "@/app/dashboard/confirmButton";
import EmojiGrid from "@/app/dashboard/emojiGrid";
import Field from "@/app/dashboard/field";
import PodStage from "@/app/dashboard/podStage";
import { call, ErrorNote, Loading, useAsync } from "@/lib/ipc";
import { type RegistryEntryRow, SATURN_MEMORY_ID } from "@/lib/registry";

// module-level so it is stable for useAsync — nothing here depends on props
const load = () =>
    Promise.all([
        call<RegistryEntryRow[]>("list_registry"),
        call<Record<string, number>>("count_memory_items"),
    ]);
const ADD = "+";
const memories = (n: number) => `${n} ${n === 1 ? "memory" : "memories"}`;

// create (inside the "+" pod) or edit (inside an open store's pod) one store:
// a name, an emoji and the note the agent reads as guidance
function StoreForm({
    entry,
    onSaved,
    onCancel,
}: {
    entry?: RegistryEntryRow;
    onSaved: () => void;
    onCancel: () => void;
}) {
    // controlled — React resets uncontrolled fields after a form action, which
    // would wipe the user's input when the save fails
    const [name, setName] = useState(entry?.name ?? "");
    const [description, setDescription] = useState(entry?.description ?? "");
    const [error, setError] = useState<string | null>(null);

    const save = async (formData: FormData) => {
        setError(null);
        try {
            await call("save_memory_store", {
                id: entry?.id ?? null,
                name: String(formData.get("name") ?? ""),
                emoji: String(formData.get("emoji") ?? ""),
                description: String(formData.get("description") ?? ""),
            });
        } catch (err) {
            setError(err instanceof Error ? err.message : "Something went wrong");
            return;
        }
        onSaved();
    };

    return (
        <form action={save} className={"flex flex-col gap-3"}>
            <Field
                label={"Name"}
                name={"name"}
                required
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
            />
            <div className={"flex flex-col gap-1"}>
                <span className={"font-mono text-xs text-gray-400"}>Emoji</span>
                <EmojiGrid initial={entry?.emoji || "🧠"} />
            </div>
            <Field
                label={"Note"}
                name={"description"}
                rows={3}
                placeholder={"What should the agent remember here?"}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
            />
            <span className={"font-mono text-xs text-gray-400"}>
                The agent sees this note as guidance for what belongs in the store.
            </span>
            {error && <ErrorNote error={error} />}
            <div className={"flex items-center gap-3"}>
                <ActionButton
                    className={`rounded-full border border-foreground px-4 py-1.5 font-mono text-sm
                        transition-colors duration-200 hover:bg-foreground hover:text-background`}
                >
                    {entry ? "Save →" : "Add →"}
                </ActionButton>
                <button
                    type={"button"}
                    onClick={onCancel}
                    className={"font-mono text-sm text-gray-400 hover:text-foreground"}
                >
                    Cancel
                </button>
            </div>
        </form>
    );
}

// persistent agent-memory stores, one floating pod each; tap opens a pod in place
export default function Memory() {
    const { data, error, loading, reload } = useAsync(load);
    const [open, setOpen] = useState<string | null>(null);
    const stores = (data?.[0] ?? []).filter((entry) => entry.kind === "memory");
    const counts = data?.[1] ?? {};
    const close = () => setOpen(null);
    const done = () => {
        close();
        reload();
    };

    const head = (entry: RegistryEntryRow, o: boolean) => (
        <div className={"flex min-w-0 items-center gap-2.5"}>
            <span aria-hidden className={"text-2xl"}>
                {entry.emoji}
            </span>
            <div className={"min-w-0"}>
                <div className={"truncate font-mono text-sm font-medium"}>{entry.name}</div>
                {!o && (
                    <div className={"font-mono text-xs whitespace-nowrap text-gray-400"}>
                        {memories(counts[entry.id] ?? 0)}
                    </div>
                )}
            </div>
        </div>
    );

    return (
        <div className={"flex flex-col gap-6"}>
            {/* no visible title: the nav chip already names the tab */}
            <h1 className={"sr-only"}>Memory</h1>

            {loading && <Loading what={"Loading stores"} />}
            {error && <ErrorNote error={error} retry={reload} />}

            <PodStage
                open={open}
                onOpenChange={setOpen}
                pods={[
                    ...stores.map((entry) => ({
                        key: entry.id,
                        label: entry.name,
                        render: (o: boolean) =>
                            !o ? (
                                head(entry, false)
                            ) : (
                                <div className={"flex flex-col gap-3"}>
                                    {head(entry, true)}
                                    <div className={"flex items-center gap-2"}>
                                        <Link
                                            href={`/dashboard/memory/store?id=${entry.id}`}
                                            className={`inline-flex flex-1 items-center justify-center rounded-full border
                                                border-foreground px-4 py-2 font-mono text-sm transition-colors
                                                duration-200 hover:bg-foreground hover:text-background`}
                                        >
                                            {memories(counts[entry.id] ?? 0)} →
                                        </Link>
                                        {/* Saturn's own store is undeletable — the
                                            server refuses it, so showing the
                                            button would only offer a rejection */}
                                        {entry.id !== SATURN_MEMORY_ID && (
                                            <ConfirmButton
                                                // only throws on a malformed id; a row that
                                                // is already gone resolves false, and either
                                                // way the refetch shows the truth
                                                onConfirm={async () => {
                                                    await call("delete_registry_entry", {
                                                        id: entry.id,
                                                    }).catch(() => {});
                                                    done();
                                                }}
                                            />
                                        )}
                                    </div>
                                    <StoreForm entry={entry} onSaved={done} onCancel={close} />
                                </div>
                            ),
                    })),
                    {
                        key: ADD,
                        label: "New memory store",
                        dashed: true,
                        render: (o: boolean) =>
                            o ? (
                                <div className={"flex flex-col gap-3"}>
                                    <div className={"font-mono text-sm"}>New memory store</div>
                                    <StoreForm onSaved={done} onCancel={close} />
                                </div>
                            ) : (
                                <div className={"flex items-center gap-1.5 font-mono text-sm"}>
                                    <span aria-hidden>+</span> New memory store
                                </div>
                            ),
                    },
                ]}
            />
        </div>
    );
}
