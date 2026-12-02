import AsciiSaturn from "./asciiSaturn";

// shell for the landing page: the Saturn sky fills the first screen.
// Children render outside the scene viewport so pages can append sections
// below the first screen; main is the positioning context for page overlays.
export default function SaturnLayout({ children }: { children: React.ReactNode }) {
    return (
        <main className={"relative"}>
            <div
                data-ascii-bounds
                className={"relative flex h-dvh flex-col items-center justify-center overflow-hidden"}
            >
                <AsciiSaturn />
                <div className={"absolute bottom-2 right-2"}>
                    <small className={"text-gray-400 font-mono"}>© 2026 Wilcus Industries.</small>
                </div>
            </div>
            {children}
        </main>
    );
}
