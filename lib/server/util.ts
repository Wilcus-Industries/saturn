export function errMsg(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

/** Postgres text and jsonb refuse a NUL and a lone surrogate, both of which a JS
 *  string carries freely (a UTF-16 cut through an emoji, a decoded `\u0000`).
 *  The Rust stored them: SQLite text took the NUL, `from_utf16_lossy` turned the
 *  surrogate into U+FFFD. Both become U+FFFD here, at the sinks that persist
 *  run output and model text. */
export const pgText = (s: string): string => s.toWellFormed().replaceAll("\0", "�");

/** `JSON.stringify` for a jsonb parameter, every string value through `pgText`. */
export const pgJson = (v: unknown): string =>
    JSON.stringify(v, (_k, x: unknown) => (typeof x === "string" ? pgText(x) : x));
