"use client";

import { useRef } from "react";
import ProviderLogo from "@/app/dashboard/providerLogos";
import SecretForm from "./secretForm";

// what `provider_status` returns, one row per provider, in the backend's order
export type ProviderStatus = { id: string; name: string; enabled: boolean };

const HINT = "font-mono text-xs text-gray-400";

// what each provider's key form says and which write-only command it posts to,
// keyed by `provider_status` id. A row with no entry still gets its tile but no
// form: falling back to another provider's command would store the key under
// the wrong secret.
const KEY_FORMS: Record<string, { hint: string; field: string; placeholder: string; cmd: string }> = {
    openrouter: {
        hint: "Create a key at openrouter.ai/keys — it funds every call to an OpenRouter model.",
        field: "OpenRouter API key",
        placeholder: "sk-or-...",
        cmd: "set_openrouter_key",
    },
    anthropic: {
        hint: "Create a key at console.anthropic.com — it funds every call to an Anthropic model.",
        field: "Anthropic API key",
        placeholder: "sk-ant-...",
        cmd: "set_anthropic_key",
    },
};

// The tile for one provider plus its connection modal.
//
// Not ModalShell: that wraps its children in its own <form>, and the modal's
// body is SecretForm, which is a <form>. Nesting them is invalid HTML, and
// re-implementing SecretForm's write-only convention here to fit ModalShell's
// action would put the "blank means keep" rule in two places. A native <dialog>
// gives the same backdrop, Escape-to-close and focus trap with no state at all.
export default function ProviderModal({
    provider,
    reload,
}: {
    provider: ProviderStatus;
    reload: () => void;
}) {
    const ref = useRef<HTMLDialogElement>(null);
    const form = KEY_FORMS[provider.id];

    return (
        <>
            {/* a real button with visible text as its name; the greyed-out look is
                never the disabled attribute — the modal is where you go to fix
                being disconnected */}
            <button
                type={"button"}
                onClick={() => ref.current?.showModal()}
                // fixed width so the squares sit on one pitch: without it each
                // tile is as wide as its own label and the icons come out ragged
                className={`flex w-20 flex-col items-center gap-2 p-1 focus-visible:outline-2
                    focus-visible:outline-offset-2 focus-visible:outline-foreground`}
            >
                <span
                    className={`flex h-14 w-14 items-center justify-center rounded-[22%] border
                        border-foreground/15 bg-foreground/5 transition-colors duration-200
                        hover:bg-foreground/10
                        ${provider.enabled ? "" : "opacity-40 grayscale"}`}
                >
                    <ProviderLogo id={provider.id} name={provider.name} className={"h-8 w-8"} />
                </span>
                {/* same treatment as the toolbox's ModelChip label: a name
                    longer than the tile wraps rather than widening it */}
                <span
                    className={"w-full break-words text-center font-mono text-xs leading-tight"}
                >
                    {provider.name}
                </span>
            </button>

            <dialog
                ref={ref}
                // only a click on the dialog box itself is a backdrop click; the
                // panel below carries the padding so nothing inside can hit this
                onClick={(e) => {
                    if (e.target === ref.current) ref.current?.close();
                }}
                className={`m-auto w-full max-w-md rounded-2xl border border-foreground/10 bg-background
                    p-0 text-foreground backdrop:bg-background/70 backdrop:backdrop-blur-sm`}
            >
                <div className={"flex flex-col gap-4 p-6"}>
                    <h2 className={"font-mono text-xl"}>{provider.name}</h2>

                    {form && (
                        <>
                            <p className={HINT}>{form.hint}</p>
                            <SecretForm
                                field={form.field}
                                placeholder={form.placeholder}
                                isSet={provider.enabled}
                                cmd={form.cmd}
                                onSaved={() => {
                                    reload();
                                    ref.current?.close();
                                }}
                            />
                        </>
                    )}
                </div>
            </dialog>
        </>
    );
}
