import { expect, test } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "./proxy";

const at = (path: string, cookie?: string) =>
    proxy(new NextRequest(`http://localhost:3000${path}`, { headers: cookie ? { cookie } : {} }));
const SESSION = "better-auth.session_token=x";

test("/ is public for strangers, sends a cookie holder into the app; /dashboard stays gated", () => {
    expect(at("/").headers.get("location")).toBeNull();
    expect(at("/", SESSION).headers.get("location")).toBe("http://localhost:3000/dashboard/agent");
    expect(at("/dashboard/agent").headers.get("location")).toBe("http://localhost:3000/login");
    expect(at("/dashboard/agent", SESSION).headers.get("location")).toBeNull();
});
