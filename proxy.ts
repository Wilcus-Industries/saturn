import { NextResponse, type NextRequest } from "next/server";
import { getSessionCookie } from "better-auth/cookies";

// Keeps strangers out of the dashboard's page shells. Optimistic: this only
// checks that a session cookie is PRESENT, never that it is valid — the
// authoritative check is `requireUser()` on every RPC and the event stream,
// which is why /api/** is not gated here (an API caller gets a 401, not a
// redirect to an HTML page). /login does its own real session check before
// sending a signed-in visitor into the app: a stale cookie bounced from /login
// by a presence check like this one would leave its owner no way to sign in.
// "/" is the public landing page; a cookie holder is sent on into the app.
export function proxy(request: NextRequest) {
    const signedIn = !!getSessionCookie(request);
    if (request.nextUrl.pathname === "/") {
        return signedIn ? NextResponse.redirect(new URL("/dashboard/agent", request.url)) : NextResponse.next();
    }
    if (signedIn) return NextResponse.next();
    return NextResponse.redirect(new URL("/login", request.url));
}

export const config = {
    matcher: ["/", "/dashboard/:path*"],
};
