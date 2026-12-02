"use client";

import { useState } from "react";
import ConfirmButton from "@/app/dashboard/confirmButton";
import Field from "@/app/dashboard/field";
import { Plus, Wrench } from "@/app/dashboard/icons";
import ModalShell from "@/app/dashboard/modalShell";
import { call } from "@/lib/ipc";
import type { ProviderSpec, RegistryEntryRow } from "@/lib/registry";

const SPECS: { id: ProviderSpec; label: string; hint: string; placeholder: string }[] = [
    {
        id: "openai",
        label: "OpenAI-compatible",
        hint: "Chat completions — the URL that ends before /chat/completions",
        placeholder: "https://api.example.com/v1",
    },
    {
        id: "anthropic",
        label: "Anthropic-compatible",
        hint: "Messages API — the URL that ends before /v1/messages",
        placeholder: "https://api.example.com",
    },
];

// the square of a provider tile: the site's favicon, or the wrench when the
// server found none (or the stored one will not decode)
function ProviderIcon({ icon }: { icon: string }) {
    const [failed, setFailed] = useState(false);
    if (!icon || failed) return <Wrench className={"h-7 w-7 text-foreground/60"} />;
    return (
        // a data: URL the server fetched and stored, so there is nothing for
        // next/image to optimise and no remote request
        // eslint-disable-next-line @next/next/no-img-element
        <img
            src={icon}
            alt={""}
            draggable={false}
            onError={() => setFailed(true)}
            className={"pointer-events-none h-8 w-8 shrink-0 select-none object-contain"}
        />
    );
}

// One tile in Settings' provider row plus its modal: with `entry`, a provider
// the user added (click to edit or delete); without, the dashed "+" tile that
// adds one. Same pitch as ProviderModal's tiles, so the row reads as one set.
export default function CustomProviderModal({
    entry,
    onSaved,
    onDelete,
}: {
    entry?: RegistryEntryRow;
    onSaved: () => void;
    onDelete?: (id: string) => void | Promise<void>;
}) {
    // controlled, for the reason mcpEntryModal gives
    const [name, setName] = useState("");
    const [baseUrl, setBaseUrl] = useState("");
    const [spec, setSpec] = useState<ProviderSpec>("openai");
    const [apiKey, setApiKey] = useState("");
    const [clearKey, setClearKey] = useState(false);

    const chosen = SPECS.find((s) => s.id === spec) ?? SPECS[0];

    return (
        <ModalShell
            title={entry ? "Edit provider" : "Custom provider"}
            submitLabel={entry ? "Save →" : "Add →"}
            action={async () => {
                try {
                    await call<string>("save_model_provider", {
                        id: entry?.id ?? null,
                        name,
                        baseUrl,
                        spec,
                        apiKey,
                        clearKey,
                    });
                } catch (err) {
                    return { error: err instanceof Error ? err.message : "Save failed" };
                }
                onSaved();
            }}
            onOpen={() => {
                setName(entry?.name ?? "");
                setBaseUrl(entry?.server_url ?? "");
                setSpec(entry?.provider?.spec ?? "openai");
                setApiKey("");
                setClearKey(false);
            }}
            trigger={(open) => (
                <button
                    type={"button"}
                    onClick={open}
                    className={`flex w-20 flex-col items-center gap-2 p-1 focus-visible:outline-2
                        focus-visible:outline-offset-2 focus-visible:outline-foreground`}
                >
                    <span
                        className={`flex h-14 w-14 items-center justify-center overflow-hidden rounded-[22%]
                            border transition-colors duration-200 hover:bg-foreground/10
                            ${
                                entry
                                    ? `border-foreground/15 bg-foreground/5 ${entry.has_token ? "" : "opacity-40 grayscale"}`
                                    : "border-dashed border-foreground/30 text-gray-400"
                            }`}
                    >
                        {entry ? <ProviderIcon icon={entry.provider?.icon ?? ""} /> : <Plus className={"h-6 w-6"} />}
                    </span>
                    <span className={"w-full break-words text-center font-mono text-xs leading-tight"}>
                        {entry ? entry.name : "Custom"}
                    </span>
                </button>
            )}
        >
            <Field
                label={"Name"}
                name={"name"}
                required
                autoFocus
                maxLength={60}
                value={name}
                onChange={(e) => setName(e.target.value)}
            />

            {/* picked once: saved model ids only mean something on the API
                they were listed for, so an existing provider just names its */}
            {entry ? (
                <p className={"font-mono text-xs text-gray-400"}>{chosen.label}</p>
            ) : (
                <fieldset className={"flex flex-col gap-1"}>
                    <legend className={"mb-1 font-mono text-xs text-gray-400"}>API</legend>
                    {SPECS.map((s) => (
                        <label key={s.id} className={"flex items-center gap-2 font-mono text-sm"}>
                            <input
                                type={"radio"}
                                name={"spec"}
                                checked={spec === s.id}
                                onChange={() => setSpec(s.id)}
                            />
                            {s.label}
                        </label>
                    ))}
                </fieldset>
            )}

            <Field
                label={"Base URL"}
                name={"baseUrl"}
                type={"url"}
                required
                placeholder={chosen.placeholder}
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
            />
            <p className={"-mt-2 font-mono text-xs text-gray-400"}>
                {chosen.hint}. It must be reachable from the internet: a local or private address
                is refused.
            </p>

            <Field
                label={"API key"}
                name={"apiKey"}
                type={"password"}
                autoComplete={"off"}
                required={!entry}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={entry?.has_token ? "•••• Set — leave blank to keep" : ""}
            />

            {entry?.has_token && (
                <label className={"flex items-center gap-2 font-mono text-xs text-gray-400"}>
                    <input
                        type={"checkbox"}
                        name={"clearKey"}
                        checked={clearKey}
                        onChange={(e) => setClearKey(e.target.checked)}
                    />
                    Clear stored key
                </label>
            )}

            {/* the tile has no room for a bin, so delete lives here; the row
                going away unmounts this modal with it */}
            {entry && onDelete && (
                <div className={"flex items-center gap-2 font-mono text-xs text-gray-400"}>
                    Remove this provider
                    <ConfirmButton onConfirm={() => onDelete(entry.id)} />
                </div>
            )}
        </ModalShell>
    );
}
