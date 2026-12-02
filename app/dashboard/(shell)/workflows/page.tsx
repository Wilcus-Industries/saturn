"use client";

import { useState } from "react";
import PodStage from "@/app/dashboard/podStage";
import { call, ErrorNote, Loading, useAsync } from "@/lib/ipc";
import WorkflowPod, { type CardRow, WorkflowForm } from "./workflowCard";

// module-level so it's stable — useAsync takes `load` as its dependency
const load = () => call<CardRow[]>("list_workflows");
const ADD = "+";

// scheduled agentic workflows, one floating pod each; tap opens a pod in place
export default function Workflows() {
    const { data, error, loading, reload } = useAsync(load);
    const [open, setOpen] = useState<string | null>(null);
    const close = () => setOpen(null);

    return (
        <div className={"flex flex-col gap-6"}>
            {/* no visible title: the nav chip already names the tab */}
            <h1 className={"sr-only"}>Workflows</h1>

            {loading && <Loading what={"Loading workflows"} />}
            {error && <ErrorNote error={error} retry={reload} />}

            {/* the "+" pod renders immediately: creating doesn't need the list */}
            <PodStage
                open={open}
                onOpenChange={setOpen}
                pods={[
                    ...(data ?? []).map((w) => ({
                        key: w.id,
                        label: w.name,
                        // on or off at a glance: green when scheduled, red when not
                        tint: w.active ? "var(--color-green-500)" : "var(--color-red-500)",
                        render: (o: boolean) => (
                            <WorkflowPod workflow={w} open={o} onChanged={reload} onClose={close} />
                        ),
                    })),
                    {
                        key: ADD,
                        label: "New workflow",
                        dashed: true,
                        render: (o: boolean) =>
                            o ? (
                                <div className={"flex flex-col gap-3"}>
                                    <div className={"font-mono text-sm"}>New workflow</div>
                                    <WorkflowForm onSaved={close} onCancel={close} />
                                </div>
                            ) : (
                                <div className={"flex items-center gap-1.5 font-mono text-sm"}>
                                    <span aria-hidden>+</span> New workflow
                                </div>
                            ),
                    },
                ]}
            />
        </div>
    );
}
