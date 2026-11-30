import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Set here, unconditionally, rather than as overridable defaults: these reach
// the globalSetup (this process) and every worker (spawned with this env), and
// a DATABASE_URL left in the shell pointing at the dev database must never
// receive test rows. Several agents run tests against saturn_test at once, so
// tests create their own user (testUser) and touch only its rows.
Object.assign(process.env, {
    DATABASE_URL: "postgres://saturn:saturn@127.0.0.1:5432/saturn_test",
    SATURN_SECRET_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
    BETTER_AUTH_SECRET: "test-only-better-auth-secret-0123456789abcdef",
    BETTER_AUTH_URL: "http://localhost:3000",
    SATURN_SELF_HOSTED: "",
});

export default defineConfig({
    resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)) } },
    test: {
        environment: "node",
        globalSetup: ["scripts/migrate.mjs"],
    },
});
