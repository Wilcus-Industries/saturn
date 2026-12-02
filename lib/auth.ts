// better-auth over the app's one pg Pool. Google is the only way in: email +
// password is off and no other provider is registered, so every account is an
// address Google has verified. Without both Google credentials nobody can sign
// in, and /login says so instead of offering a button.
// better-auth reads BETTER_AUTH_SECRET and BETTER_AUTH_URL from the environment
// itself; the Google variables are read here (contract §5: env vars are read
// only here and in lib/server/env.ts). Its tables are in db/schema.sql.
import { betterAuth } from "better-auth";
import { nextCookies } from "better-auth/next-js";
import { db } from "@/lib/server/db";

const clientId = process.env.GOOGLE_CLIENT_ID;
const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
const google = clientId && clientSecret ? { clientId, clientSecret } : undefined;

export const auth = betterAuth({
    database: db,
    emailAndPassword: { enabled: false },
    socialProviders: { ...(google && { google }) },
    plugins: [nextCookies()], // nextCookies must stay last
});
