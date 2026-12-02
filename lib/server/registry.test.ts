// Port of the tests in the desktop app's registry.rs, plus tenancy, the seeded rows
// and the refresh single-flight. `testUser()` makes a user with no seeded rows
// (seedUser is not called), which is what the Rust's `Tmp` did by deleting them.
import { describe, expect, it } from "vitest";
import { db } from "@/lib/server/db";
import type { DiscoveredTool, TokenSet } from "@/lib/server/mcp";
import {
    buildUserCatalog,
    computerRow,
    deleteEntry,
    type Entry,
    freshMcpToken,
    getUserRegistry,
    importSkill,
    MAX_ENTRIES_PER_KIND,
    type McpOauth,
    mcpSecrets,
    mergeTools,
    parseTools,
    saveComputer,
    saveEntry,
    saveMcpServer,
    saveVariable,
    setMcpTools,
    setSaturnTools,
    skillFromText,
    storeMcpOauth,
    variableLookup,
    variableValue,
    writeMcpOauth,
} from "@/lib/server/registry";
import {
    canCallTool,
    DEFAULT_COMPUTER_LIMITS,
    DEFAULT_COMPUTER_SESSION,
    MAX_COMPUTER_LIMITS,
    MAX_MCP_TOOLS,
    type McpTool,
} from "@/lib/registry";
import { MEMORY_ID, TOOLS_ID } from "@/lib/server/saturn";
import { get, has, Secret, set } from "@/lib/server/secrets";
import { seedUser } from "@/lib/server/store";
import { testUser } from "@/lib/server/testing";

const only = (rows: Entry[], kind: string) => rows.find((r) => r.kind === kind)!;
const mcp = (u: string, token = "", url = "https://s.test/mcp") =>
    saveMcpServer(u, null, "S", url, token, false, "[]");
const never = async (): Promise<TokenSet> => {
    throw new Error("must not refresh");
};
const count = async (sql: string, args: unknown[]) => (await db.query(sql, args)).rows[0].count as number;

describe("skill import", () => {
    it("a skill file names itself from front matter then from the path", () => {
        const p = "ponytail/SKILL.md";
        expect(skillFromText("---\nname: Ponytail\ndescription: x\n---\n\nbe lazy\n", p)).toEqual(["Ponytail", "be lazy"]);
        // no front matter: SKILL.md takes the directory, anything else its stem
        expect(skillFromText("be lazy\n", p)).toEqual(["ponytail", "be lazy"]);
        expect(skillFromText("be lazy", "caveman.md")[0]).toBe("caveman");
        // a bare SKILL.md (the browser's File.name) has no directory to borrow
        expect(skillFromText("x", "SKILL.md")[0]).toBe("SKILL");
        // quotes and CRLF fences
        expect(skillFromText("---\r\nname: 'Quoted'\r\n---\r\nbody", p)).toEqual(["Quoted", "body"]);
        // an unterminated fence is content, not metadata
        expect(skillFromText("---\nname: nope", p)).toEqual(["ponytail", "---\nname: nope"]);
    });

    it("importing a skill file saves one uncapped entry", async () => {
        const u = await testUser();
        const id = await importSkill(u, "ponytail/SKILL.md", `---\nname: Ponytail\n---\n${"x".repeat(200_000)}`);
        const row = (await getUserRegistry(u)).find((r) => r.id === id)!;
        expect([row.kind, row.name]).toEqual(["skill", "Ponytail"]);
        expect(row.description.length).toBe(200_000);

        await expect(importSkill(u, "SKILL.md", "y".repeat((1 << 20) + 1))).rejects.toThrow("File too large");
    });
});

describe("registry CRUD", () => {
    /** CRUD for all four kinds plus the config round trip. */
    it("round trips every kind", async () => {
        const u = await testUser();
        const m = await saveMcpServer(
            u, null, "Notion", "https://mcp.notion.com/mcp", "tok-123", false,
            `[{"name":"search","access":"read","enabled":true}]`,
        );
        const skill = await saveEntry(u, "skill", null, "Tone", "", "write tersely");
        const memory = await saveEntry(u, "memory", null, "Notes", "", "long term");
        const v = await saveVariable(u, null, "API key", "hunter2", false, true);
        const plain = await saveVariable(u, null, "Region", "eu-west-1", false, false);

        let rows = await getUserRegistry(u);
        expect(rows).toHaveLength(5);
        const row = only(rows, "mcp");
        expect(row.id).toBe(m);
        expect(row.server_url).toBe("https://mcp.notion.com/mcp");
        expect(row.tools).toEqual([{ name: "search", access: "read", enabled: true }]);
        expect(row.has_token).toBe(true);
        expect(row.connected).toBe(false);

        const s = only(rows, "skill");
        expect([s.id, s.name, s.emoji, s.description]).toEqual([skill, "Tone", "⚙️", "write tersely"]);
        expect([only(rows, "memory").id, only(rows, "memory").emoji]).toEqual([memory, "🧠"]);

        const sv = rows.find((r) => r.id === v)!;
        expect([sv.secret, sv.value]).toEqual([true, ""]);
        const pv = rows.find((r) => r.id === plain)!;
        expect([pv.secret, pv.value]).toEqual([false, "eu-west-1"]);
        // ...and only the secret one is in the secret table
        expect(await has(u, Secret.Variable(v))).toBe(true);
        expect(await has(u, Secret.Variable(plain))).toBe(false);

        // the wire shape is exactly the Rust Entry's
        expect(Object.keys(row).sort()).toEqual(
            ["connected", "description", "emoji", "has_token", "id", "kind", "name", "secret", "server_url", "tools", "value"],
        );

        // updates keep ids and hit the right kind
        await saveEntry(u, "skill", skill, "Tone v2", "🎯", "still tersely");
        rows = await getUserRegistry(u);
        expect([only(rows, "skill").name, only(rows, "skill").emoji]).toEqual(["Tone v2", "🎯"]);
        // the kind guard: a skill id is not editable through the memory form
        await expect(saveEntry(u, "memory", skill, "x", "", "")).rejects.toThrow("Not found");
        await expect(saveEntry(u, "variable", null, "x", "", "")).rejects.toThrow("Unsupported kind");
    });

    /** The read path is the one place a secret could escape to the UI. */
    it("the read path never carries a secret", async () => {
        const u = await testUser();
        const id = await mcp(u, "super-secret-token");
        await writeMcpOauth(u, id, { accessToken: "at-secret", refreshToken: "rt-secret", clientSecret: "cs-secret" });
        const sv = await saveVariable(u, null, "k", "value-secret", false, true);

        const rows = await getUserRegistry(u);
        const json = JSON.stringify(rows);
        for (const leaked of ["super-secret-token", "at-secret", "rt-secret", "cs-secret", "value-secret"]) {
            expect(json).not.toContain(leaked);
        }
        const m = rows.find((r) => r.id === id)!;
        expect(m.has_token && m.connected).toBe(true);
        expect(rows.find((r) => r.id === sv)!.value).not.toContain("value");
    });

    /** A pending set has no access token yet — `connected` must stay false. */
    it("a pending oauth set is not connected", async () => {
        const u = await testUser();
        const id = await mcp(u);
        await writeMcpOauth(u, id, { clientId: "cid", state: "st", codeVerifier: "cv" });
        const [row] = await getUserRegistry(u);
        expect([row.connected, row.has_token]).toEqual([false, false]);
    });

    /** The write-only convention as the save action drives it, end to end. */
    it("a blank token box keeps the stored token", async () => {
        const u = await testUser();
        const id = await mcp(u, "tok-original");
        await saveMcpServer(u, id, "S renamed", "https://s.test/mcp", "", false, "[]");
        expect(await get(u, Secret.McpToken(id))).toBe("tok-original");

        await saveMcpServer(u, id, "S", "https://s.test/mcp", "ignored", true, "[]");
        expect(await has(u, Secret.McpToken(id))).toBe(false);

        // same convention on a secret variable, where mode comes from storage
        const v = await saveVariable(u, null, "k", "v1", false, true);
        await saveVariable(u, v, "k", "", false, false);
        expect(await variableValue(u, v)).toBe("v1");
        // ...and the submitted `secret=false` must not have downgraded the mode
        const row = (await getUserRegistry(u)).find((r) => r.id === v)!;
        expect(row.secret && row.value === "").toBe(true);
        await saveVariable(u, v, "k", "", true, false);
        expect(await variableValue(u, v)).toBeNull();
    });

    /** `has_token` is the only thing telling the variable modal a value is stored. */
    it("has_token follows the kind", async () => {
        const u = await testUser();
        const secret = await saveVariable(u, null, "k", "sk-live", false, true);
        const plain = await saveVariable(u, null, "region", "eu", false, false);
        const empty = await saveVariable(u, null, "blank", "x", false, false);
        await saveVariable(u, empty, "blank", "", false, false);
        const m = await mcp(u, "tok");

        let rows = await getUserRegistry(u);
        const hasTok = (id: string) => rows.find((r) => r.id === id)!.has_token;
        expect([hasTok(secret), hasTok(plain), hasTok(empty), hasTok(m)]).toEqual([true, true, false, true]);

        await saveVariable(u, secret, "k", "", true, false);
        rows = await getUserRegistry(u);
        expect(hasTok(secret)).toBe(false);
    });

    it("a regular variable takes the submitted value verbatim", async () => {
        const u = await testUser();
        const v = await saveVariable(u, null, "Region", "eu-west-1", false, false);
        await saveVariable(u, v, "Region", "", false, false);
        expect(await variableValue(u, v)).toBe("");
        expect(await has(u, Secret.Variable(v))).toBe(false);
    });

    /** The substitution seam resolves both flavours of variable and nothing else. */
    it("the variable lookup resolves both flavours", async () => {
        const u = await testUser();
        const s = await saveVariable(u, null, "tok", "sk-live", false, true);
        const r = await saveVariable(u, null, "region", "eu", false, false);
        const skill = await saveEntry(u, "skill", null, "not a variable", "", "");
        const lookup = variableLookup(u);
        expect(await lookup(s)).toBe("sk-live");
        expect(await lookup(s.toUpperCase())).toBe("sk-live");
        expect(await lookup(r)).toBe("eu");
        expect(await lookup(skill)).toBeNull();
        expect(await lookup("../../etc/passwd")).toBeNull();
        expect(await lookup(crypto.randomUUID())).toBeNull();
    });

    /** Deleting an entry takes its secrets and its memory items with it. */
    it("delete sweeps secrets and memory items", async () => {
        const u = await testUser();
        const m = await mcp(u, "tok");
        await writeMcpOauth(u, m, { accessToken: "at" });
        const mem = await saveEntry(u, "memory", null, "Notes", "", "");
        for (const [entry, text] of [[mem, "mine"], [m, "another store"]]) {
            await db.query(
                `insert into memory_item (id, user_id, entry_id, content, created_at) values ($1, $2, $3, $4, $5)`,
                [crypto.randomUUID(), u, entry, text, Date.now()],
            );
        }
        const items = (entry: string) =>
            count(`select count(*) from memory_item where user_id = $1 and entry_id = $2`, [u, entry]);

        expect(await deleteEntry(u, m)).toBe(true);
        expect(await has(u, Secret.McpToken(m))).toBe(false);
        expect(await has(u, Secret.McpOauth(m))).toBe(false);
        expect(await items(m)).toBe(0);
        expect(await items(mem)).toBe(1);

        expect(await deleteEntry(u, crypto.randomUUID())).toBe(false);
        await expect(deleteEntry(u, "not-a-uuid")).rejects.toThrow("Invalid id");

        // an oauth write for a row that is already gone leaves no secret behind
        const gone = crypto.randomUUID();
        await expect(writeMcpOauth(u, gone, { accessToken: "at" })).rejects.toThrow("Not found");
        expect(await has(u, Secret.McpOauth(gone))).toBe(false);
    });

    /** Hostile ids never reach a query or a secret account. */
    it("hostile ids are refused at every entry point", async () => {
        const u = await testUser();
        for (const bad of [
            "",
            "3f1a2b4c-1111-4222-8333-44445555666",
            "3f1a2b4c-1111-4222-8333-4444555566667",
            "3f1a2b4c-1111-4222-8333-44445555666g",
            "3f1a2b4c-1111-4222-8333-444455556666\n",
            "../../../etc/passwd",
            "' or 1=1 --",
        ]) {
            expect(await mcpSecrets(u, bad)).toBeNull();
            expect(await variableValue(u, bad)).toBeNull();
            await expect(writeMcpOauth(u, bad, {})).rejects.toThrow("Not found");
            await expect(setMcpTools(u, bad, [])).rejects.toThrow("Not found");
            // optionalId trims first (as the Rust did), so the "\n" case is a
            // well-formed id that matches no row
            if (bad) await expect(saveEntry(u, "skill", bad, "s", "", "")).rejects.toThrow(/^(Invalid id|Not found)$/);
        }
        // an uppercase id updates the row and writes the secret under the
        // canonical account — never a second, unsweepable one
        const id = await mcp(u);
        expect(await saveMcpServer(u, id.toUpperCase(), "S", "https://s.test/mcp", "tok", false, "[]")).toBe(id);
        expect(await has(u, Secret.McpToken(id))).toBe(true);
        expect(await deleteEntry(u, id.toUpperCase())).toBe(true);
        expect(await count(`select count(*) from secret where user_id = $1`, [u])).toBe(0);
    });

    /** The save-time URL guard: a refused URL leaves no row and no secret. */
    it("a refused server url writes nothing", async () => {
        const u = await testUser();
        const save = (url: string) => saveMcpServer(u, null, "S", url, "tok", false, "[]");
        await expect(save("file:///etc/passwd")).rejects.toThrow("Server URL must be http or https");
        await expect(save("not a url")).rejects.toThrow("Invalid server URL");
        expect(await getUserRegistry(u)).toEqual([]);
        expect(await count(`select count(*) from secret where user_id = $1`, [u])).toBe(0);

        // the save-time guard is scheme-only and resolver-free
        await save("http://127.0.0.1:8765/mcp");
    });

    it("caps and names are enforced on insert only", async () => {
        const u = await testUser();
        await expect(saveEntry(u, "skill", null, "  ", "", "")).rejects.toThrow("Name is required (max 60 chars)");
        await expect(saveEntry(u, "skill", null, "x".repeat(61), "", "")).rejects.toThrow("Name is required");
        // skills are uncapped: the instructions *are* the skill
        await saveEntry(u, "skill", null, "s", "", "x".repeat(200_001));
        await expect(saveEntry(u, "memory", null, "m", "", "x".repeat(2001))).rejects.toThrow("Note too long");
        await expect(saveEntry(u, "skill", "nope", "s", "", "")).rejects.toThrow("Invalid id");
        await expect(saveVariable(u, null, "v", "", false, true)).rejects.toThrow("Value is required");
        await expect(saveVariable(u, null, "v", "x".repeat(4097), false, true)).rejects.toThrow("Value too long");

        for (let i = 1; i < MAX_ENTRIES_PER_KIND; i++) await saveEntry(u, "skill", null, `s${i}`, "", "");
        await expect(saveEntry(u, "skill", null, "one too many", "", "")).rejects.toThrow(
            "Limit of 50 skill entries reached",
        );
        // the cap is on insert; an update of an existing row still works
        const existing = (await getUserRegistry(u))[0].id;
        await saveEntry(u, "skill", existing, "renamed", "", "");
        // ...and it is per kind, and per user
        await saveEntry(u, "memory", null, "still fine", "", "");
        await saveEntry(await testUser(), "skill", null, "another user", "", "");
    });
});

describe("tool lists", () => {
    /** Least privilege on discovery, and the call gate that backs it up. */
    it("merge tools and the call gate stay least privilege", () => {
        const existing: McpTool[] = [
            { name: "search", access: "write", enabled: true, description: "stale" },
            { name: "gone", access: "write", enabled: true },
        ];
        const discovered: DiscoveredTool[] = [
            { name: "search", readOnly: true, description: "fresh", params: [] },
            { name: "write_page", readOnly: false, description: "", params: [] },
            { name: "unknown", description: "", params: [] },
        ];
        const merged = mergeTools(existing, discovered);
        expect(merged).toHaveLength(3); // 'gone' must not survive
        expect([merged[0].access, merged[0].enabled, merged[0].description]).toEqual(["read", true, "fresh"]);
        expect([merged[1].access, merged[1].enabled]).toEqual(["write", false]);
        expect([merged[2].access, merged[2].enabled]).toEqual(["read", false]);
        expect("readOnly" in merged[2]).toBe(false);

        // a stale annotation is dropped when the server stops sending one
        expect("readOnly" in mergeTools([{ ...merged[0] }], [{ name: "search", description: "", params: [] }])[0]).toBe(false);

        // the cap truncates, it does not error
        const many = Array.from({ length: MAX_MCP_TOOLS + 5 }, (_, i) => ({ name: `t${i}`, description: "", params: [] }));
        expect(mergeTools([], many)).toHaveLength(MAX_MCP_TOOLS);

        const gated = (readOnly: boolean | undefined, access: "read" | "write") =>
            canCallTool({ name: "t", access, enabled: true, ...(readOnly === undefined ? {} : { readOnly }) });
        expect(gated(false, "read")).toBe(false);
        expect(gated(false, "write")).toBe(true);
        expect(gated(true, "read")).toBe(true);
        expect(gated(undefined, "read")).toBe(true);
    });

    /** parseTools is a trust boundary — the list arrives as a JSON string. */
    it("parse tools rejects malformed lists", () => {
        expect(parseTools("[]")).toEqual([]);
        for (const [raw, err] of [
            ["{}", "Invalid tools"],
            ["not json", "Invalid tools"],
            ["[null]", "Invalid tools"],
            ["[[]]", "Invalid tools"],
            [`[{"access":"read","enabled":true}]`, "Tool names must be 1-60 chars"],
            [`[{"name":"  ","access":"read","enabled":true}]`, "Tool names must be 1-60 chars"],
            [`[{"name":"a","access":"admin","enabled":true}]`, "Invalid tool access"],
            [`[{"name":"a","access":"read","enabled":"yes"}]`, "Invalid tools"],
            [
                `[{"name":"a","access":"read","enabled":true},{"name":" a ","access":"write","enabled":true}]`,
                "Duplicate tool name: a",
            ],
        ]) {
            expect(() => parseTools(raw), raw).toThrow(err);
        }
        expect(() => parseTools(`[{"name":"${"x".repeat(61)}","access":"read","enabled":true}]`)).toThrow();
        const many = Array.from({ length: MAX_MCP_TOOLS + 1 }, (_, i) => `{"name":"t${i}","access":"read","enabled":true}`);
        expect(() => parseTools(`[${many.join(",")}]`)).toThrow("Invalid tools");
        // only {name, access, enabled} survive — readOnly cannot be forged
        expect(parseTools(`[{"name":"a","access":"read","enabled":true,"readOnly":true}]`)).toEqual([
            { name: "a", access: "read", enabled: true },
        ]);
    });

    /** A settings save re-sends only {name, access, enabled}; discovered metadata survives. */
    it("saving an mcp entry keeps discovered metadata", async () => {
        const u = await testUser();
        const id = await mcp(u);
        await setMcpTools(
            u,
            id,
            mergeTools([], [
                {
                    name: "search",
                    readOnly: true,
                    description: "full text search",
                    params: [{ name: "q", type: "string", required: true }],
                },
            ]),
        );
        await saveMcpServer(u, id, "S", "https://s.test/mcp", "", false, `[{"name":"search","access":"read","enabled":false}]`);
        const [tool] = (await mcpSecrets(u, id))!.tools;
        expect(tool.description).toBe("full text search");
        expect(tool.params![0].name).toBe("q");
        expect(tool.readOnly).toBe(true);
        expect(tool.enabled).toBe(false); // the submitted grant still wins
    });

    /** The catalog every designer node and grant edge resolves against. */
    it("build user catalog shapes each chip", async () => {
        const u = await testUser();
        await seedUser(u); // the saturn row must stay out of the toolbox
        const m = await saveMcpServer(u, null, "Notion", "https://n.test/mcp", "", false, "[]");
        const skill = await saveEntry(u, "skill", null, "Tone", "", "");
        const memory = await saveEntry(u, "memory", null, "Notes", "", "");
        const v = await saveVariable(u, null, "Key", "v", false, true);

        const catalog = buildUserCatalog(await getUserRegistry(u));
        expect(catalog.size).toBe(5); // + Saturn's own memory store, a real store
        expect([...catalog.values()].some((e) => e.category === ("saturn" as never))).toBe(false);
        const server = catalog.get(`mcp:${m}:*`)!;
        expect([server.category, server.label, server.toolName, server.outputs[0].id, server.config![0].id]).toEqual(
            ["mcp", "Notion", "*", "tool", "exclude"],
        );
        expect(server.missing).toBeFalsy();
        expect(catalog.get(`skill:${skill}`)!.outputs[0].id).toBe("skill");
        expect(catalog.get(`memory:${memory}`)!.outputs[0].id).toBe("memory");
        expect(catalog.get(`variable:${v}`)!.outputs[0].id).toBe("value");
        for (const e of catalog.values()) expect(e.outputs[0].kind).toBe("value");
    });
});

describe("mcp oauth", () => {
    const expired = (): McpOauth => ({
        clientId: "cid",
        tokenUrl: "https://s.test/token",
        accessToken: "old-at",
        refreshToken: "old-rt",
        expiresAt: Date.now() - 1,
    });

    /** Expired → refreshed once, rotated refresh token persisted, absent
     *  expires_in clears the expiry. */
    it("fresh mcp token refreshes and persists", async () => {
        const u = await testUser();
        const id = await mcp(u);
        await writeMcpOauth(u, id, expired());
        const rotate = async (_: McpOauth, resource: string): Promise<TokenSet> => {
            expect(resource).toBe("https://s.test/mcp"); // the resource is the server url
            return { accessToken: "new-at", refreshToken: "new-rt", expiresAt: null };
        };

        const [token, oauth] = await freshMcpToken(u, (await mcpSecrets(u, id))!, rotate);
        expect(token).toBe("new-at");
        expect(oauth.refreshToken).toBe("new-rt");
        expect("expiresAt" in oauth).toBe(false);
        const reread = (await mcpSecrets(u, id))!;
        expect([reread.oauth.accessToken, reread.oauth.refreshToken]).toEqual(["new-at", "new-rt"]);
        // no expiry now → not refreshable, and the manual token short-circuits
        await freshMcpToken(u, reread, never);

        await set(u, Secret.McpToken(id), "manual", false);
        const [manual] = await freshMcpToken(u, (await mcpSecrets(u, id))!, never);
        expect(manual).toBe("manual");
    });

    /** A refused refresh drops the set (persisted) instead of failing. */
    it("a refused refresh clears the set instead of failing", async () => {
        const u = await testUser();
        const id = await mcp(u);
        await writeMcpOauth(u, id, expired());
        const [token, oauth] = await freshMcpToken(u, (await mcpSecrets(u, id))!, async () => {
            throw new Error("invalid_grant");
        });
        expect(token).toBeNull();
        expect(oauth).toEqual({});
        expect((await mcpSecrets(u, id))!.oauth).toEqual({});
        expect((await getUserRegistry(u))[0].connected).toBe(false);
    });

    /** An unexpired or incomplete set is left alone. */
    it("fresh mcp token leaves a valid or incomplete set alone", async () => {
        const u = await testUser();
        const id = await mcp(u);
        const base: McpOauth = { ...expired(), accessToken: "at", expiresAt: Date.now() + 60_000 };
        const past = Date.now() - 1;
        for (const oauth of [
            base,
            { ...base, expiresAt: past, tokenUrl: undefined },
            { ...base, expiresAt: past, clientId: undefined },
            { ...base, expiresAt: past, refreshToken: undefined },
            { ...base, expiresAt: undefined },
        ]) {
            await writeMcpOauth(u, id, oauth);
            const [token] = await freshMcpToken(u, (await mcpSecrets(u, id))!, never);
            expect(token).toBe("at");
        }
    });

    /** Two concurrent calls on one expired set spend the refresh token once. */
    it("concurrent refreshes of one set are single-flight", async () => {
        const u = await testUser();
        const id = await mcp(u);
        await writeMcpOauth(u, id, expired());
        let calls = 0;
        const rotate = async (): Promise<TokenSet> => {
            calls++;
            await new Promise((r) => setTimeout(r, 20));
            return { accessToken: `at-${calls}`, refreshToken: `rt-${calls}`, expiresAt: Date.now() + 60_000 };
        };
        const entry = (await mcpSecrets(u, id))!;
        const [a, b] = await Promise.all([freshMcpToken(u, entry, rotate), freshMcpToken(u, entry, rotate)]);
        expect(calls).toBe(1);
        expect([a[0], b[0]]).toEqual(["at-1", "at-1"]);
    });

    it("store mcp oauth maps the authorization onto the stored set", async () => {
        const u = await testUser();
        const id = await mcp(u);
        const meta = { authorizationEndpoint: "https://a/auth", tokenEndpoint: "https://a/token", registrationEndpoint: null, scope: null };
        const at = await storeMcpOauth(u, id, {
            meta,
            clientId: "cid",
            clientSecret: null,
            tokens: { accessToken: "at", refreshToken: null, expiresAt: 5 },
        });
        expect(at).toBe("at");
        expect((await mcpSecrets(u, id))!.oauth).toEqual({
            clientId: "cid",
            authUrl: "https://a/auth",
            tokenUrl: "https://a/token",
            accessToken: "at",
            expiresAt: 5,
        });
        expect((await getUserRegistry(u))[0].connected).toBe(true);
    });
});

describe("tenancy and the seeded rows", () => {
    it("user B cannot read, save over, set tools on, or delete user A's entries", async () => {
        const a = await testUser();
        const b = await testUser();
        const m = await saveMcpServer(a, null, "A's", "https://a.test/mcp", "tok-a", false, "[]");
        const v = await saveVariable(a, null, "A's", "secret-a", false, true);
        const s = await saveEntry(a, "skill", null, "A's", "", "");

        expect(await getUserRegistry(b)).toEqual([]);
        expect(await mcpSecrets(b, m)).toBeNull();
        expect(await variableValue(b, v)).toBeNull();
        await expect(saveMcpServer(b, m, "B", "https://b.test/mcp", "tok-b", false, "[]")).rejects.toThrow("Not found");
        await expect(saveVariable(b, v, "B", "x", false, false)).rejects.toThrow("Not found");
        await expect(saveEntry(b, "skill", s, "B", "", "")).rejects.toThrow("Not found");
        await expect(setMcpTools(b, m, [])).rejects.toThrow("Not found");
        await expect(writeMcpOauth(b, m, { accessToken: "x" })).rejects.toThrow("Not found");
        for (const id of [m, v, s]) expect(await deleteEntry(b, id)).toBe(false);

        // A's rows and secrets are untouched; B's failed saves left nothing behind
        const rows = await getUserRegistry(a);
        expect(rows.map((r) => r.name)).toEqual(["A's", "A's", "A's"]);
        expect(await get(a, Secret.McpToken(m))).toBe("tok-a");
        expect(await variableValue(a, v)).toBe("secret-a");
        expect(await count(`select count(*) from secret where user_id = $1`, [b])).toBe(0);
    });

    it("both users' seeded rows share ids, stay independent and cannot be deleted", async () => {
        const a = await testUser();
        const b = await testUser();
        await seedUser(a);
        await seedUser(b);
        await seedUser(a); // idempotent

        for (const u of [a, b]) {
            await expect(deleteEntry(u, MEMORY_ID)).rejects.toThrow("Saturn's memory store cannot be deleted");
            await expect(deleteEntry(u, TOOLS_ID)).rejects.toThrow("Saturn's own tools cannot be deleted");
            // Postgres would match the uppercase spelling of the same uuid
            await expect(deleteEntry(u, TOOLS_ID.toUpperCase())).rejects.toThrow("cannot be deleted");
        }

        const tools = (rows: Entry[]) => rows.find((r) => r.id === TOOLS_ID)!.tools;
        const rowsA = await getUserRegistry(a);
        expect(rowsA[0].id).toBe(TOOLS_ID); // created_at 0 pins Saturn first
        expect(rowsA.find((r) => r.id === MEMORY_ID)!.kind).toBe("memory");
        const full = tools(rowsA).length;
        expect(full).toBeGreaterThan(0);
        // hosted: the shell tool is not on the surface at all
        expect(tools(rowsA).some((t) => t.name === "run_command")).toBe(false);

        // A turns a builtin off; B's grants are unaffected
        await setSaturnTools(a, parseTools(`[{"name":"delete_workflow","access":"write","enabled":false}]`));
        expect(tools(await getUserRegistry(a)).find((t) => t.name === "delete_workflow")!.enabled).toBe(false);
        expect(tools(await getUserRegistry(b)).find((t) => t.name === "delete_workflow")!.enabled).toBe(true);
        // an empty stored list still merges back to the full surface
        await setSaturnTools(a, parseTools("[]"));
        expect(tools(await getUserRegistry(a))).toHaveLength(full);

        // A renames Saturn's memory store; B's is its own row
        await saveEntry(a, "memory", MEMORY_ID, "A's memory", "", "");
        expect((await getUserRegistry(b)).find((r) => r.id === MEMORY_ID)!.name).toBe("Saturn");
    });
});

describe("computers", () => {
    const pair = (u: string) => saveComputer(u, null, { host: "pi.tail1.ts.net", port: 8443, sshUser: "pi" });

    it("setup creates one row per host, with defaults and a catalog chip", async () => {
        const u = await testUser();
        const id = await pair(u);
        // the same machine set up again is the same computer
        expect(await saveComputer(u, null, { host: "pi.tail1.ts.net", port: 9443, sshUser: "pi" })).toBe(id);
        const row = only(await getUserRegistry(u), "computer");
        expect(row).toMatchObject({ id, name: "pi", emoji: "\u{1F5A5}️", has_token: false });
        expect(row.computer).toEqual({
            host: "pi.tail1.ts.net",
            port: 9443,
            sessions: [DEFAULT_COMPUTER_SESSION],
            screen: true,
            shell: true,
            sshUser: "pi",
            limits: DEFAULT_COMPUTER_LIMITS,
        });
        expect(buildUserCatalog([row]).get(`computer:${id}`)).toMatchObject({
            category: "computer",
            outputs: [{ id: "computer", kind: "value" }],
        });
    });

    it("settings clamp limits and validate sessions", async () => {
        const u = await testUser();
        const id = await pair(u);
        await saveComputer(u, id, {
            name: "Box",
            emoji: "",
            description: "",
            screen: false,
            shell: false,
            sessions: ["main", "work", "main"],
            limits: { rounds: 0, turns: 1e9, taskMinutes: 7.6, outputKb: "x" },
        });
        const { config, name } = await computerRow(u, id);
        expect(name).toBe("Box");
        expect(config.sessions).toEqual(["main", "work"]);
        expect(config).toMatchObject({ screen: false, shell: false, host: "pi.tail1.ts.net" });
        expect(config.limits).toEqual({
            ...DEFAULT_COMPUTER_LIMITS,
            rounds: 1,
            turns: MAX_COMPUTER_LIMITS.turns,
            taskMinutes: 8,
        });
        for (const sessions of [[], ["Main"], ["a b"], Array.from({ length: 9 }, (_, i) => `s${i}`), "main"]) {
            await expect(saveComputer(u, id, { sessions }), JSON.stringify(sessions)).rejects.toThrow("Sessions");
        }
        await expect(saveComputer(u, id, { limits: [1] })).rejects.toThrow("Invalid limits");
        await expect(saveComputer(u, null, { name: "no host" })).rejects.toThrow("no address");
    });

    it("has_token follows the computer token, and delete sweeps it", async () => {
        const u = await testUser();
        const id = await pair(u);
        await set(u, Secret.ComputerToken(id), "t".repeat(64), false);
        expect(only(await getUserRegistry(u), "computer").has_token).toBe(true);
        // the daemon is unreachable here (no tailnet key): delete still goes through
        expect(await deleteEntry(u, id)).toBe(true);
        expect(await get(u, Secret.ComputerToken(id))).toBeNull();
        await expect(computerRow(u, id)).rejects.toThrow("Not found");
    });

    it("another user's computer is Not found", async () => {
        const [a, b] = await Promise.all([testUser(), testUser()]);
        const id = await pair(a);
        await expect(computerRow(b, id)).rejects.toThrow("Not found");
        await expect(saveComputer(b, id, { name: "mine" })).rejects.toThrow("Not found");
        expect((await getUserRegistry(b)).some((r) => r.id === id)).toBe(false);
        // a computer id is no other kind's id either
        await expect(computerRow(a, await mcp(a))).rejects.toThrow("Not found");
    });
});
