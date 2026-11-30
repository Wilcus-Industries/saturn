import { redirect } from "next/navigation";

// The app opens on the agent chat, as the desktop window did (its url was
// /dashboard/agent/ in tauri.conf.json); proxy.ts sends a stranger on to /login.
export default function Home() {
    redirect("/dashboard/agent");
}
