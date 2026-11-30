// Every environment variable the app reads, in one place (lib/auth.ts reads the
// better-auth and social-provider ones itself — those are better-auth's own
// names). Nothing else may touch process.env.
//
// The required values are getters, validated at first use rather than at
// import: `next build` imports server modules (db.ts builds its Pool at import)
// with no runtime env present, and must not fail for it — the build never
// connects. `selfHosted` is a plain property so tests can flip it.

function required(name: string): string {
    const v = process.env[name];
    if (v) return v;
    if (process.env.NEXT_PHASE === "phase-production-build") return "";
    throw new Error(`${name} is not set (see .env.example)`);
}

let secretKey: Buffer | undefined;

export const env = {
    get databaseUrl(): string {
        return required("DATABASE_URL");
    },

    /** 32 bytes for AES-256-GCM (secrets.ts), given as hex or base64. */
    get secretKey(): Buffer {
        if (secretKey) return secretKey;
        const raw = required("SATURN_SECRET_KEY").trim();
        const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
        if (key.length !== 32) {
            throw new Error(
                "SATURN_SECRET_KEY must be 32 bytes as hex or base64 — generate one with `openssl rand -base64 32`",
            );
        }
        return (secretKey = key);
    },

    /** The public origin the app is served at (OAuth redirects, webhook URLs). */
    get baseUrl(): string {
        return required("BETTER_AUTH_URL").replace(/\/+$/, "");
    },

    /** The operator trusts every account with the host machine (contract §5). */
    selfHosted: process.env.SATURN_SELF_HOSTED === "1",
};
