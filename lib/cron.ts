// human-readable summaries for the 4 cron shapes the visual builder emits;
// anything else is returned verbatim

const DAY_NAMES = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];

export const pad2 = (n: number) => String(n).padStart(2, "0");

function ordinal(n: number): string {
    if (n % 100 >= 11 && n % 100 <= 13) return `${n}th`;
    if (n % 10 === 1) return `${n}st`;
    if (n % 10 === 2) return `${n}nd`;
    if (n % 10 === 3) return `${n}rd`;
    return `${n}th`;
}

// plain non-negative integer within [min, max], else null (no ranges/steps/lists)
function num(field: string, min: number, max: number): number | null {
    if (!/^\d+$/.test(field)) return null;
    const n = Number(field);
    return n >= min && n <= max ? n : null;
}

// "*/n" step (minute field only), n a plain integer in [2, 30], else null
function minuteStep(field: string): number | null {
    if (!field.startsWith("*/")) return null;
    return num(field.slice(2), 2, 30);
}

const FIELD_RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];

// the grammar the scheduler runs and the validator checks: per field `*` or a
// plain in-range integer, plus `*/n` on the minute field. Shared here so the
// designer, the validator (lib/server/workflow.ts) and the scheduler
// (lib/server/runner.ts) read one definition.
export const isValidCron = (fields: string[]): boolean =>
    fields.length === 5 &&
    fields.every(
        (f, i) => f === "*" || num(f, ...FIELD_RANGES[i]) !== null || (i === 0 && minuteStep(f) !== null),
    );

// Does the cron fire at this instant? Evaluated against UTC fields — the
// scheduler always has, whatever the server's or the user's zone. Plain AND
// across all 5 fields: the standard dom/dow OR rule is deliberately skipped
// because the builder never restricts both. Invalid cron never matches. The
// scheduler (lib/server/runner.ts) calls this every minute.
export function cronMatches(cron: string, atMs: number): boolean {
    const fields = cron.trim().split(/\s+/);
    if (!isValidCron(fields)) return false;
    const d = new Date(atMs);
    const values = [d.getUTCMinutes(), d.getUTCHours(), d.getUTCDate(), d.getUTCMonth() + 1, d.getUTCDay()];
    return fields.every((f, i) => {
        if (f === "*") return true;
        const step = i === 0 ? minuteStep(f) : null;
        return step !== null ? values[i] % step === 0 : Number(f) === values[i];
    });
}

export function describeCron(cron: string): string {
    const fields = cron.trim().split(/\s+/);
    if (fields.length !== 5) return cron;
    const [mF, hF, domF, monF, dowF] = fields;
    if (monF !== "*") return cron;

    // * * * * *  /  */n * * * *  (the builder only steps minutes with all-star rest)
    if (hF === "*" && domF === "*" && dowF === "*") {
        if (mF === "*") return "Every minute";
        const step = minuteStep(mF);
        if (step !== null) return `Every ${step} minutes`;
    }

    const m = num(mF, 0, 59);
    if (m === null) return cron;

    // m * * * *
    if (hF === "*" && domF === "*" && dowF === "*") return `Hourly at :${pad2(m)}`;

    const h = num(hF, 0, 23);
    if (h === null) return cron;
    const time = `${pad2(h)}:${pad2(m)}`;

    // m h * * *
    if (domF === "*" && dowF === "*") return `Daily at ${time}`;

    // m h * * d
    if (domF === "*") {
        const d = num(dowF, 0, 6);
        return d === null ? cron : `${DAY_NAMES[d]} at ${time}`;
    }

    // m h D * *
    if (dowF === "*") {
        const dom = num(domF, 1, 31);
        return dom === null ? cron : `Monthly on the ${ordinal(dom)} at ${time}`;
    }

    return cron;
}
