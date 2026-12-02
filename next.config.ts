import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";
import { env } from "./lib/server/env";

// Saturn runs as one long-lived Node server (`next start`): the pages are still
// all "use client", but API routes (better-auth, /api/rpc, /api/events) and the
// background loops started from instrumentation.ts need a real server, so there
// is no `output: "export"`. There is no `trailingSlash` either — it would 308
// every API route and better-auth callback to a slash-suffixed path.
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
//     lh3.googleusercontent.com serves the signed-in account's Google picture
//     (the chat sidebar's user row).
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
        "img-src 'self' data: https://www.google.com https://*.gstatic.com https://lh3.googleusercontent.com",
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
    devIndicators: false,
    async headers() {
        return [{ source: "/:path*", headers: securityHeaders() }];
    },
};

// `next dev` refuses its own dev assets and the HMR socket to any hostname but
// the one it was started with, so a dev server reached through its public
// origin (a tunnel, a tailnet name) renders but never hot-reloads. Allow that
// one hostname, in dev only; `next build` and `next start` get no entry.
export default function config(phase: string): NextConfig {
    if (phase !== PHASE_DEVELOPMENT_SERVER) return nextConfig;
    return { ...nextConfig, allowedDevOrigins: [new URL(env.baseUrl).hostname] };
}
