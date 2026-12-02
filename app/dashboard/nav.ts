import { Database, Desktop, DiagramProject, Gear, Robot } from "./icons";

// the top bar's destinations. Slash-less, as Next serves them — a trailing
// slash would cost a 308 hop on every click.
export const NAV = [
    // /dashboard/agent, not /dashboard: isActive matches on a segment boundary,
    // so a base of "/dashboard" would light this tab on every page in the shell.
    { label: "Agent", href: "/dashboard/agent", icon: Robot },
    { label: "Workflows", href: "/dashboard/workflows", icon: DiagramProject },
    { label: "Memory", href: "/dashboard/memory", icon: Database },
    { label: "Computers", href: "/dashboard/computers", icon: Desktop },
    { label: "Settings", href: "/dashboard/settings", icon: Gear },
];

// Normalizes both sides, so an href or path that still carries a trailing
// slash lights the same chip as the slash-less one. Segment-boundary match, so
// /dashboard/memory does not light up for a hypothetical /dashboard/memories.
const trim = (path: string) => path.replace(/\/+$/, "");

export function isActive(pathname: string, { href }: { href: string }) {
    const base = trim(href);
    const here = trim(pathname);
    return here === base || here.startsWith(`${base}/`);
}
