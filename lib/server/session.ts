// Who is calling. Every server entry point (the RPC route, the event stream,
// the OAuth callback) resolves the user here; everything below takes userId.
import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { seedUser } from "@/lib/server/store";

export class Unauthorized extends Error {
    constructor() {
        super("Unauthorized");
        this.name = "Unauthorized";
    }
}

// ponytail: grows by one id per user who signs in, never evicted — a few dozen
// bytes each. Upgrade if it matters: an LRU, or seed at sign-up instead.
const seeded = new Set<string>();

export async function requireUser(): Promise<string> {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) throw new Unauthorized();
    const userId = session.user.id;
    if (!seeded.has(userId)) {
        await seedUser(userId);
        seeded.add(userId);
    }
    return userId;
}
