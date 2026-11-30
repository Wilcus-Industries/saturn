import type { Metadata } from "next";
import {Geist, Geist_Mono} from "next/font/google";
import "./globals.css";

// next/font downloads these at BUILD time and serves them from this origin as
// static assets, so nothing is fetched from Google at runtime — which is what
// lets them load under next.config.ts's `font-src 'self'` CSP.
const geistSans = Geist({
    variable: "--font-geist-sans",
    subsets: ["latin"],
});

const geistMono = Geist_Mono({
    variable: "--font-geist-mono",
    subsets: ["latin"],
});

export const metadata: Metadata = { title: "Saturn" };

// Backspace outside a text field is history-back in some browsers, and on a Mac
// keyboard the Delete key IS Backspace — the designer deletes a selection with
// it, and losing the whole page to a stray keypress loses that canvas state.
// Killed once here instead of in every handler: <head> and not an effect,
// because an event during the hydration window would still fire the default;
// capture phase so it lands before any handler; preventDefault only, so
// propagation — and the designer's own Backspace/Delete branch — still runs. A
// real text field keeps Backspace.
const DEFAULTS_SCRIPT =
    `addEventListener("keydown",function(e){var t=e.target||{};` +
    `if(e.key==="Backspace"&&!(t.isContentEditable||/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName||"")))e.preventDefault()},true)`;

export default function RootLayout({
                                       children,
                                   }: Readonly<{
    children: React.ReactNode;
}>) {
    return (
        <html
            lang="en"
            suppressHydrationWarning
            className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}>
            <head>
                <script dangerouslySetInnerHTML={{ __html: DEFAULTS_SCRIPT }} />
            </head>
            <body className="min-h-full flex flex-col">
                {children}
            </body>
        </html>
    );
}
