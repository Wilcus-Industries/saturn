// better-auth over the app's one pg Pool: email + password always, Google and
// GitHub sign-in only when their OAuth app credentials are configured.
// better-auth reads BETTER_AUTH_SECRET and BETTER_AUTH_URL from the environment
// itself; the social-provider variables are read here (contract §5: env vars are
// read only here and in lib/server/env.ts). Its tables are in db/schema.sql.
import { APIError, betterAuth } from "better-auth";
import { nextCookies } from "better-auth/next-js";
import { db } from "@/lib/server/db";
import { env } from "@/lib/server/env";

function provider(id: string, secret: string) {
    const clientId = process.env[id];
    const clientSecret = process.env[secret];
    return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

const google = provider("GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET");
const github = provider("GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET");

export const auth = betterAuth({
    database: db,
    emailAndPassword: { enabled: true },
    socialProviders: { ...(google && { google }), ...(github && { github }) },
    databaseHooks: {
        user: {
            create: {
                // A self-hosted instance trusts every account with the host machine
                // (the shell tool, local providers), so the first account owns it
                // and sign-up closes behind it — open sign-up there would be
                // remote code execution for strangers.
                // ponytail: count-then-insert, not atomic — two sign-ups racing
                // the very first one can both get in. Ceiling: the instant an
                // instance is born. Upgrade: an advisory lock around the insert.
                before: async () => {
                    if (!env.selfHosted) return;
                    const { rows } = await db.query(`select exists (select 1 from "user") as taken`);
                    if (rows[0].taken) {
                        throw new APIError("FORBIDDEN", {
                            message: "Sign-up is closed: this Saturn instance already has its owner.",
                        });
                    }
                },
            },
        },
    },
    plugins: [nextCookies()], // nextCookies must stay last
});
