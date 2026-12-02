"use client";

import { useEffect, useState } from "react";
import ActionButton from "@/app/dashboard/actionButton";
import Field from "@/app/dashboard/field";
import { call } from "@/lib/ipc";

// one variable the toolbox lists. secret = the write-only mode (value never
// reaches the client; hasValue mirrors the registry's derived has_token). For a
// regular (non-secret) variable the value IS viewable/editable, so value carries
// the plaintext; for secrets it is ''.
export type VariableRow = {
    id: string;
    name: string;
    secret: boolean;
    hasValue: boolean;
    value: string;
};

// add/edit modal for one variable, opened from the toolbox's variables split.
// Controlled by the toolbox (target = existing row, or "new"). Follows the
// settings skillModal conventions: controlled inputs (React resets uncontrolled
// fields after a form action, which would wipe input on an error return), inline
// error from the failed call. A secret checkbox picks the mode at creation only
// (locked on edit — flipping could reveal a write-only secret): secret =
// write-only value field (blank keeps, checkbox clears); regular = a plaintext
// value field, prefilled + editable. The write-only rules are enforced on the server;
// success closes and asks the designer's page to refetch the registry.
export default function VariableModal({
    target,
    onClose,
    onSaved,
}: {
    target: VariableRow | "new";
    onClose: () => void;
    // a variable was written or deleted — the toolbox list and the catalog
    // entries derived from it are stale until the page refetches
    onSaved: () => void;
}) {
    const editing = target === "new" ? null : target;
    // mode fixed at creation: new variables default to regular (unchecked); an
    // existing row keeps its stored mode and the checkbox is disabled below.
    const [secret, setSecret] = useState(editing?.secret ?? false);
    const [error, setError] = useState<string | null>(null);
    const [name, setName] = useState(editing?.name ?? "");
    // regular variables are viewable — prefill from the stored plaintext; secrets
    // stay write-only so their field always starts blank
    const [value, setValue] = useState(editing && !editing.secret ? editing.value : "");
    const [confirmDelete, setConfirmDelete] = useState(false);
    const [deleting, setDeleting] = useState(false);

    // Escape closes; listener only lives while the modal is open
    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape") onClose();
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [onClose]);

    const onDelete = async () => {
        if (!editing) return;
        if (!confirmDelete) {
            setConfirmDelete(true);
            return;
        }
        setDeleting(true);
        try {
            await call("delete_registry_entry", { id: editing.id });
        } catch (err) {
            setError(err instanceof Error ? err.message : "Something went wrong");
            setDeleting(false);
            setConfirmDelete(false);
            return;
        }
        onClose();
        onSaved();
    };

    return (
        <div
            className={"fixed inset-0 z-50 flex items-center justify-center bg-background/70 p-4 backdrop-blur-sm"}
            onClick={onClose}
        >
            {/* clicks inside the panel must not reach the backdrop */}
            <div
                role={"dialog"}
                aria-modal
                aria-label={editing ? "Edit variable" : "New variable"}
                className={"w-full max-w-md overscroll-contain rounded-2xl border border-foreground/10 bg-background p-6 shadow-[0_24px_60px_-20px_rgba(0,0,0,0.5)]"}
                onClick={(e) => e.stopPropagation()}
            >
                <form
                    action={async (formData) => {
                        setError(null);
                        try {
                            await call("save_variable", {
                                id: editing?.id ?? null,
                                name: String(formData.get("name") ?? "").trim(),
                                value: String(formData.get("value") ?? "").trim(),
                                clearValue: formData.get("clearValue") === "on",
                                // ignored on edit — the server reads the stored mode
                                secret: formData.get("secret") === "on",
                            });
                        } catch (err) {
                            setError(err instanceof Error ? err.message : "Something went wrong");
                            return;
                        }
                        onClose();
                        onSaved();
                    }}
                    className={"flex flex-col gap-4"}
                >
                    <h2 className={"font-mono text-xl"}>
                        {editing ? "Edit variable" : "New variable"}
                    </h2>
                    <p className={"font-mono text-xs text-gray-400"}>
                        {secret
                            ? "The value is stored server-side and never shown again — nodes carry only an opaque placeholder, resolved inside app actions at run time."
                            : "A plain variable — viewable and editable here; nodes still carry an opaque placeholder, resolved inside app actions at run time."}
                    </p>

                    {editing && <input type={"hidden"} name={"id"} value={editing.id} />}

                    <Field
                        label={"Name"}
                        name={"name"}
                        required
                        autoFocus
                        maxLength={60}
                        spellCheck={false}
                        autoComplete={"off"}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                    />

                    {/* mode picked once at creation; locked on edit (see comment above) */}
                    <label
                        className={`flex items-center gap-2 font-mono text-xs ${
                            editing ? "text-gray-500" : "text-gray-400"
                        }`}
                    >
                        <input
                            type={"checkbox"}
                            name={"secret"}
                            checked={secret}
                            disabled={!!editing}
                            onChange={(e) => setSecret(e.target.checked)}
                        />
                        Secret (write-only, never revealed)
                    </label>

                    <Field
                        label={"Value"}
                        name={"value"}
                        type={secret ? "password" : "text"}
                        required={!editing}
                        autoComplete={"off"}
                        spellCheck={false}
                        value={value}
                        onChange={(e) => setValue(e.target.value)}
                        placeholder={
                            secret && editing?.hasValue ? "•••• value set — leave blank to keep" : ""
                        }
                    />

                    {secret && editing?.hasValue && (
                        <label className={"flex items-center gap-2 font-mono text-xs text-gray-400"}>
                            <input type={"checkbox"} name={"clearValue"} />
                            Clear stored value
                        </label>
                    )}

                    {error && <p role={"alert"} className={"font-mono text-xs text-red-400"}>{error}</p>}

                    <div className={"flex items-center justify-between"}>
                        {editing ? (
                            <button
                                type={"button"}
                                onClick={onDelete}
                                disabled={deleting}
                                className={`font-mono text-xs transition-colors duration-200 ${
                                    confirmDelete ? "text-red-400" : "text-gray-400 hover:text-red-400"
                                }`}
                            >
                                {confirmDelete ? "Click again to delete" : "Delete"}
                            </button>
                        ) : (
                            <span />
                        )}
                        <ActionButton
                            className={`self-end rounded-full border border-foreground px-4 py-2
                                font-mono text-sm transition-colors duration-200
                                hover:bg-foreground hover:text-background`}
                        >
                            {editing ? "Save →" : "Add →"}
                        </ActionButton>
                    </div>
                </form>
            </div>
        </div>
    );
}
