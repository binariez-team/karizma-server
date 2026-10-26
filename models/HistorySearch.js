const { parseClientDate, bounds } = require("../utils/beirutTime");
const { AppError } = require("../middleware/errorHandler");

// The date filters and the page of the history searches (sales, returns, payments,
// disposals, purchases, supplier payments, deliveries; date audit 2026-10-25 D-13, D-18,
// D-20).
//
// Dates: every From / To / single day a screen sends is read as the Beirut day it names
// (utils/beirutTime.js), never through a bare moment() and its "yyyy" token, and is
// compared with half-open wall-clock bounds (col >= 'D 00:00:00' AND col < 'D+1
// 00:00:00'), the same rows DATE(col) BETWEEN gave but able to use the date indexes. A
// value that names no day is a 400 BAD_DATE naming its field, where it used to become
// "Invalid date" and silently match nothing.
//
// Page: the capped lists return their newest `limit` rows (100 unless the screen asks
// for up to 500) from `offset`. A screen that sends `paged: true` gets
// { rows, total, limit, offset } and can say "100 of 653" or page on; without it the
// bare array comes back, as every older web and Electron build expects.

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
// the instants a JS Date can hold (an epoch ms past them makes toISOString throw)
const MAX_EPOCH_MS = 8.64e15;

/**
 * The Beirut day of a search date, or null when blank. Accepts what the screens send:
 * 'YYYY-MM-DD', a wall-clock 'YYYY-MM-DD HH:mm(:ss)' (older bundles), an ISO instant
 * (a p-calendar Date) or epoch ms. Anything else → DateError naming `field`.
 */
function searchDay(value, field) {
    if (value === undefined || value === null || value === "") return null;
    if (typeof value === "number" && Math.abs(value) <= MAX_EPOCH_MS) {
        value = new Date(value).toISOString();
    }
    return parseClientDate(value, field).day;
}

/**
 * `AND col >= ? AND col < ?` for the inclusive days from..to (either may be null),
 * pushing the bounds onto `params`. "" when both are null.
 */
function dayRange(col, from, to, params) {
    let sql = "";
    if (from) {
        sql += ` AND ${col} >= ?`;
        params.push(bounds(from, from).lo);
    }
    if (to) {
        sql += ` AND ${col} < ?`;
        params.push(bounds(to, to).hi);
    }
    return sql;
}

// limit / offset: absent means the default; otherwise an integer in [min, max]
const toPaging = (value, fallback, min, max) => {
    if (value === undefined || value === null || value === "") return fallback;
    const n =
        typeof value === "string" || typeof value === "number"
            ? Number(value)
            : NaN;
    if (!Number.isSafeInteger(n) || n < min || n > max) {
        throw new AppError("Invalid paging", 400);
    }
    return n;
};

/** The page a search asked for: { limit, offset, paged }. Bad values → 400. */
function pageOf(criteria) {
    return {
        limit: toPaging(criteria.limit, DEFAULT_LIMIT, 1, MAX_LIMIT),
        offset: toPaging(criteria.offset, 0, 0, Number.MAX_SAFE_INTEGER),
        paged: criteria.paged === true,
    };
}

/**
 * A capped list's answer: the bare rows, or { rows, total, limit, offset } when the
 * screen asked for it; `count()` resolves the total and runs only then.
 */
async function pageResult(page, rows, count) {
    if (!page.paged) return rows;
    return {
        rows,
        total: Number(await count()),
        limit: page.limit,
        offset: page.offset,
    };
}

module.exports = {
    DEFAULT_LIMIT,
    MAX_LIMIT,
    searchDay,
    dayRange,
    pageOf,
    pageResult,
};
