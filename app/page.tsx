import { redirect } from "next/navigation";

// The app opens on the agent chat; proxy.ts sends a stranger on to /login.
export default function Home() {
    redirect("/dashboard/agent");
}
