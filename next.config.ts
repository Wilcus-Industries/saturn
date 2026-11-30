import type { NextConfig } from "next";

// Saturn runs as one long-lived Node server (`next start`): the pages are still
// all "use client", but API routes (better-auth, /api/rpc, /api/events) and the
// background loops started from instrumentation.ts need a real server, so there
// is no `output: "export"`. There is no `trailingSlash` either — it would 308
// every API route and better-auth callback to a slash-suffixed path; internal
// hrefs that still carry a trailing slash resolve via Next's own redirect.
//
// Security headers are defense in depth. No known XSS sink (React escapes; the
// Saturn Agent transcript renders markdown through assistant-ui, not raw HTML),
// so the CSP is a safety net, and frame-ancestors/XFO keep the sign-in and MCP
// OAuth pages from being framed for click-through.
//   - script/style 'unsafe-inline': Next injects inline bootstrap scripts and
//     the designer sets many inline style attributes; no nonce pipeline here.
//   - img: 'self' + data: (console data-URL images) + Google s2 favicons (the
//     MCP and model logos). s2/favicons 301s to t*.gstatic.com/faviconV2, so
//     gstatic must be allowed too or the redirected load is silently blocked.
//   - connect 'self': model and MCP calls are all server-side; the browser only
//     talks to its own origin (RPC POSTs and the /api/events EventSource).
//   - form-action 'self': better-auth's social sign-in posts to our own origin
//     and redirects from there.
// Dev needs looser script/connect rules (React Fast Refresh evals modules, HMR
// opens a websocket); computed inside headers() so NODE_ENV is resolved when
// Next bakes the rules, not at module load.
function securityHeaders() {
    const isDev = process.env.NODE_ENV !== "production";
    const csp = [
        "default-src 'self'",
        "base-uri 'self'",
        "object-src 'none'",
        "frame-ancestors 'none'",
        "form-action 'self'",
        "img-src 'self' data: https://www.google.com https://*.gstatic.com",
        "font-src 'self' data:",
        "style-src 'self' 'unsafe-inline'",
        `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
        `connect-src 'self'${isDev ? " ws: wss:" : ""}`,
    ].join("; ");

    return [
        { key: "Content-Security-Policy", value: csp },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
        {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), browsing-topics=()",
        },
    ];
}

const nextConfig: NextConfig = {
    // the Discord Gateway loop imports `ws`, which is not on Next's default
    // server-external list (pg is) — resolve it from node_modules at runtime
    // instead of bundling it, because of its optional native peers
    serverExternalPackages: ["ws"],
    async headers() {
        return [{ source: "/:path*", headers: securityHeaders() }];
    },
};

export default nextConfig;
