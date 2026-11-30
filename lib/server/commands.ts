// Every RPC the browser can make: command name → handler. This is what
// `main.rs`'s `#[tauri::command]` functions and `generate_handler!` were, and
// `app/api/rpc/[cmd]/route.ts` is the only caller. Names, argument names and
// returned JSON shapes are the Tauri ones, unchanged, so the pages barely move.
//
// The rules every entry keeps:
//   - The route has already authenticated; a handler receives the caller's
//     `userId` and must scope every read and write to it.
//   - A handler returns a value or throws an Error whose message is meant for
//     the user (Rust's `Err(String)`) — the route sends it as `{ error }`.
//     Expected failures are never anything else, and a raw pg or fetch message
//     must not stand in for a curated one.
//   - `args` is untrusted JSON from the browser: check every field's type, and
//     every id with the uuid check before it reaches SQL (`main.rs` `check_id`,
//     "Invalid id"). Postgres would throw 22P02 on a malformed uuid; a typo'd id
//     should read as "invalid", not as a database error or "already deleted".
import { env } from "@/lib/server/env";

export const commands: Record<string, (userId: string, args: Record<string, unknown>) => Promise<unknown>> = {
    /** What this server allows, for the pages that hide the shell, cwd and local providers when hosted. */
    server_info: async () => ({ selfHosted: env.selfHosted }),
};
