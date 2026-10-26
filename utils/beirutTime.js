const moment = require("moment-timezone");
const { ReportError, sendReportError } = require("../models/reports-v2/errors");

// The one Beirut time helper of the server (date audit 2026-10-25, D-20; owner decisions
// Q1, Q3, Q4 and Q5). Every business datetime is stored as a Beirut wall-clock string
// 'YYYY-MM-DD HH:mm:ss' (the pool runs with dateStrings and sets no session time zone),
// so:
// - "now" is always taken here, from Node, never from MySQL NOW() / a column default
//   (production MySQL runs in UTC) and never from a bare moment();
// - take ONE stamp per request (requestNow(req), or `const now = nowBeirut()` once at
//   the top of a model method) and pass it down, so a document, its voucher, its lines,
//   its stock rows and its payments can never straddle a second, a midnight or a DST
//   change;
// - a date sent by a client goes through parseClientDate / resolveNewDatetime /
//   resolveEditedDatetime, which refuse bad input with a 400 naming the field.
//
// Wall-clock arithmetic (adding seconds or days to a stored string) is done on UTC
// moments: the stored string has no zone, and Beirut changes its clocks AT midnight, so
// arithmetic on a Beirut moment around 2026-03-29 / 2026-10-25 would gain or lose an
// hour. Reading the current instant (and converting a client's ISO 'Z' string) is the
// only place the Beirut zone is applied.

const TZ = "Asia/Beirut";
const FORMAT = "YYYY-MM-DD HH:mm:ss";
const DAY_FORMAT = "YYYY-MM-DD";
// The time of a past day picked without a time (Q4)
const NOON = "12:00:00";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
// 'YYYY-MM-DD', 'YYYY-MM-DD HH:mm', 'YYYY-MM-DD HH:mm:ss' (a 'T' and a fraction are
// tolerated): Beirut wall clock as typed
const WALL_RE = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?)?$/;
// An ISO instant with 'Z' or an offset (a p-calendar Date serialised by JSON)
const ZONED_RE =
    /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):?(\d{2}))$/;
// Years a client date may name: MySQL DATETIME safe, and wide enough for the old
// "1970-01-01" some search screens still send
const FIRST_YEAR = 1900;
const LAST_YEAR = 2099;

// ------------------------------------------------------------------------- errors

/**
 * A refused date: 400 { code: "BAD_DATE", message, field }. It is a ReportError, so the
 * reports v2 and partner-share handlers already send it; elsewhere a controller sends it
 * with handleDateError(error, res, next). It also carries statusCode 400 and
 * isOperational, so if it ever reaches the global errorHandler it is still a 400 with its
 * message (only `field` is lost there).
 */
class DateError extends ReportError {
    constructor(field, message) {
        super(400, "BAD_DATE", message, { field });
        this.name = "DateError";
        this.statusCode = 400;
        this.isOperational = true;
    }
}

const isDateError = (error) => error instanceof DateError;

/** Controller catch: a DateError → its 400, anything else → next(error). */
const handleDateError = (error, res, next) =>
    isDateError(error) ? sendReportError(res, error) : next(error);

// ---------------------------------------------------------------------- process

/**
 * Pin the process-wide moment default to Beirut (D-20). index.js calls it once, first
 * thing at startup; it used to be a side effect of loading models/Dispose.model.js, and
 * code that still calls a bare moment() relies on it. New code must not: use the helpers
 * below.
 */
function pinProcessTimezone() {
    moment.tz.setDefault(TZ);
    return TZ;
}

// -------------------------------------------------------------------------- now

/** The current instant as a Beirut moment (independent of the process default). */
const nowMoment = () => moment.tz(TZ);

/** The current Beirut wall clock, 'YYYY-MM-DD HH:mm:ss'. */
const nowBeirut = () => nowMoment().format(FORMAT);

// A 'now' argument may be the stamp string or a Beirut moment (reports v2 passes those)
const asNow = (now) => {
    if (now === undefined) return nowBeirut();
    if (moment.isMoment(now)) return now.clone().tz(TZ).format(FORMAT);
    if (typeof now === "string" && DATETIME_RE.test(now)) return now;
    throw new TypeError(`now must be a '${FORMAT}' string or a moment`);
};

/** Beirut today, 'YYYY-MM-DD' (of `now` when given). */
const todayBeirut = (now) => asNow(now).slice(0, 10);

const REQUEST_NOW = Symbol("beirutNow");

/**
 * The single stamp of a request: the first call takes nowBeirut() and keeps it on `req`,
 * every later call in the same request returns the same string.
 */
function requestNow(req) {
    if (!req || typeof req !== "object") return nowBeirut();
    if (!req[REQUEST_NOW]) {
        Object.defineProperty(req, REQUEST_NOW, { value: nowBeirut() });
    }
    return req[REQUEST_NOW];
}

// -------------------------------------------------------------- wall-clock values

/** A strict, real 'YYYY-MM-DD' (any year). */
const isDay = (value) =>
    typeof value === "string" &&
    DAY_RE.test(value) &&
    moment.utc(value, DAY_FORMAT, true).isValid();

// A stored 'YYYY-MM-DD HH:mm:ss' as a zone-less (UTC) moment, or a TypeError: a stored
// value that is not one is a bug (or a pool without dateStrings), never user input
const wall = (datetime) => {
    const m =
        typeof datetime === "string" && DATETIME_RE.test(datetime)
            ? moment.utc(datetime, FORMAT, true)
            : null;
    if (!m?.isValid()) throw new TypeError(`Expected a '${FORMAT}' string`);
    return m;
};

/** The day of a stored datetime, 'YYYY-MM-DD'. */
const dayOf = (datetime) => wall(datetime).format(DAY_FORMAT);

/** The time of day of a stored datetime, 'HH:mm:ss'. */
const timeOf = (datetime) => wall(datetime).format("HH:mm:ss");

/**
 * A day and a time of day as one stored value. A time that does not exist in Beirut (the
 * hour skipped when summer time starts, 2026-03-29 00:00–00:59) moves forward by that
 * hour, as the clock did.
 */
function combine(day, time) {
    const m = moment.tz(`${day} ${time}`, FORMAT, true, TZ);
    if (!m.isValid()) throw new TypeError(`Expected a day and an 'HH:mm:ss' time`);
    return m.format(FORMAT);
}

/**
 * `datetime` + `seconds` on the wall clock (no zone, so a DST change never adds or
 * removes an hour), kept on the same day: past 23:59:59 it stays at 23:59:59, before
 * 00:00:00 at 00:00:00. For a stamp that must follow its document on the same day (the
 * checkout payment of an invoice, D-21); equal stamps are ordered by id.
 */
function plusSeconds(datetime, seconds = 1) {
    if (!Number.isInteger(seconds)) throw new TypeError("seconds must be an integer");
    const day = dayOf(datetime);
    const next = wall(datetime).add(seconds, "seconds").format(FORMAT);
    if (next.slice(0, 10) === day) return next;
    return seconds > 0 ? `${day} 23:59:59` : `${day} 00:00:00`;
}

/** A calendar day `n` days after `day` (before it when `n` is negative). */
const addDays = (day, n) => {
    if (!isDay(day)) throw new TypeError(`Expected a '${DAY_FORMAT}' day`);
    return moment.utc(day, DAY_FORMAT, true).add(n, "days").format(DAY_FORMAT);
};

/** Half-open wall-clock bounds of the inclusive day range, for `col >= lo AND col < hi`. */
const bounds = (from, to) => ({
    lo: `${from} 00:00:00`,
    hi: `${addDays(to, 1)} 00:00:00`,
});

// ------------------------------------------------------------------------- months

// 'YYYY-MM' months as plain integers (year × 12 + month − 1): a month has no time zone
const monthIndex = (m) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1;
const monthAt = (i) =>
    `${String(Math.floor(i / 12)).padStart(4, "0")}-${String((i % 12) + 1).padStart(2, "0")}`;

/** The month of `now` (a Beirut moment, a stamp or a 'YYYY-MM-DD' day), 'YYYY-MM'. */
const monthOf = (now = nowMoment()) => {
    if (moment.isMoment(now)) return now.format("YYYY-MM");
    return (isDay(now) ? now : asNow(now)).slice(0, 7);
};

/** The month `n` months after `m` (before it when `n` is negative), 'YYYY-MM'. */
const addMonths = (m, n) => monthAt(monthIndex(m) + n);

// ------------------------------------------------------------------ client dates

const blank = (value) => value === undefined || value === null || value === "";

const prettyDay = (day) => moment.utc(day, DAY_FORMAT, true).format("D MMMM YYYY");

/**
 * A date sent by a client, as Beirut wall clock. Accepts
 * - 'YYYY-MM-DD'                      → { day, time: null }
 * - 'YYYY-MM-DD HH:mm' / 'HH:mm:ss'   → Beirut wall clock as typed ('T' tolerated)
 * - an ISO instant with 'Z' or ±HH:mm → converted to the Beirut wall clock
 * Fractions of a second are dropped. Anything else (absent, not a string, an impossible
 * day or time, a year outside 1900–2099) → DateError naming `field`.
 *
 * @returns {{ day: string, time: string | null, datetime: string | null }}
 */
function parseClientDate(value, field = "date") {
    const refuse = () => new DateError(field, "Pick a valid date.");
    if (typeof value !== "string") throw refuse();

    let day;
    let time = null;
    const zoned = ZONED_RE.exec(value);
    if (zoned) {
        // moment reads ISO 24:00 as the next midnight and takes any offset: an hour past
        // 23 or an offset past ±14:59 is refused here
        const [h, mi, s, oh, om] = [zoned[1], zoned[2], zoned[3], zoned[4], zoned[5]].map(
            (v) => Number(v ?? "0"),
        );
        const m = moment.utc(value, moment.ISO_8601, true);
        if (h > 23 || mi > 59 || s > 59 || oh > 14 || om > 59 || !m.isValid()) throw refuse();
        const local = m.tz(TZ).format(FORMAT);
        day = local.slice(0, 10);
        time = local.slice(11);
    } else {
        const parts = WALL_RE.exec(value);
        if (!parts || !isDay(parts[1])) throw refuse();
        day = parts[1];
        if (parts[2] !== undefined) {
            const [h, mi, s] = [parts[2], parts[3], parts[4] ?? "00"].map(Number);
            if (h > 23 || mi > 59 || s > 59) throw refuse();
            time = `${parts[2]}:${parts[3]}:${parts[4] ?? "00"}`;
        }
    }
    const year = Number(day.slice(0, 4));
    if (year < FIRST_YEAR || year > LAST_YEAR) throw refuse();
    return { day, time, datetime: time === null ? null : combine(day, time) };
}

/** A strict 'YYYY-MM-DD' from a client (search filters), else DateError naming `field`. */
function parseDay(value, field = "date") {
    if (typeof value !== "string" || !DAY_RE.test(value)) {
        throw new DateError(field, "Pick a valid date.");
    }
    return parseClientDate(value, field).day;
}

// ------------------------------------------------------- back-dating window (Q3)

/**
 * The days a document may be dated on (Q3): from the first day of last month (Beirut)
 * to Beirut today. Never in the future.
 *
 * @returns {{ from: string, to: string }} inclusive 'YYYY-MM-DD' days
 */
function backdateWindow(now) {
    const stamp = asNow(now);
    return { from: `${addMonths(monthOf(stamp), -1)}-01`, to: stamp.slice(0, 10) };
}

/**
 * `day` must be inside the window (or, with window: false, just not after today);
 * else DateError naming `field`.
 */
function assertBackdatable(day, { field = "date", now, window = true } = {}) {
    const { from, to } = backdateWindow(now);
    if (window && (day < from || day > to)) {
        throw new DateError(field, `Pick a day from ${prettyDay(from)} to today.`);
    }
    if (day > to) throw new DateError(field, "The date cannot be in the future.");
    return day;
}

// ------------------------------------------------------------- create (Q1, Q3, Q4)

/**
 * The datetime of a NEW back-datable document (returns, deliveries, payments, expenses,
 * transfers) from the date its form sent:
 * - absent ("" / null / undefined) → now;
 * - the day must be inside the window (Q3), else DateError naming `field`;
 * - Q4: withTime (the form has a time picker whose time is honoured) and a time was sent
 *   → that day and time, but never later than now (a later time today becomes now);
 *   otherwise today → now, a past day → 12:00:00.
 * POS sales take no client date at all (Q1): stamp them with requestNow(req).
 *
 * @param {*} value the body field as sent
 * @param {{ field?: string, withTime?: boolean, now?: string, window?: boolean }} options
 *   window: false keeps only the "not in the future" check (documents outside Q3)
 * @returns {string} 'YYYY-MM-DD HH:mm:ss'
 */
function resolveNewDatetime(value, { field = "date", withTime = false, now, window = true } = {}) {
    const stamp = asNow(now);
    if (blank(value)) return stamp;
    const { day, datetime } = parseClientDate(value, field);
    assertBackdatable(day, { field, now: stamp, window });

    if (withTime && datetime) return datetime > stamp ? stamp : datetime;
    return day === stamp.slice(0, 10) ? stamp : `${day} ${NOON}`;
}

// ------------------------------------------------------------------ edit (Q3, Q5)

/**
 * The datetime of an EDITED document from the date its form sent, and the one it has
 * (Q5):
 * - absent, or the same day → the stored date AND time, unchanged (no window check: an
 *   old document can still be edited when its date is left alone);
 * - another day → that day at the stored time of day;
 * - withTime and a time was sent → that day and time, unless it is the stored value to
 *   the minute (a picker without seconds), which keeps the stored value.
 * A real change must land inside the window (Q3), never after now (a later time today
 * becomes now), and, with lockOld, the stored day must be inside the window too: a
 * document of an older month can no longer be moved. Refusals are DateErrors naming
 * `field`.
 *
 * @param {*} value the body field as sent
 * @param {string} stored the stored 'YYYY-MM-DD HH:mm:ss'
 * @param {{ field?: string, withTime?: boolean, now?: string, window?: boolean,
 *           lockOld?: boolean }} options
 * @returns {string} 'YYYY-MM-DD HH:mm:ss' (=== stored when nothing changes)
 */
function resolveEditedDatetime(
    value,
    stored,
    { field = "date", withTime = false, now, window = true, lockOld = true } = {},
) {
    const stamp = asNow(now);
    const storedDay = dayOf(stored);
    if (blank(value)) return stored;
    const { day, datetime } = parseClientDate(value, field);

    let target;
    if (withTime && datetime) {
        if (datetime.slice(0, 16) === stored.slice(0, 16)) return stored;
        target = datetime;
    } else {
        if (day === storedDay) return stored;
        target = combine(day, timeOf(stored));
    }

    if (window && lockOld && storedDay < backdateWindow(stamp).from) {
        throw new DateError(
            field,
            `This document is dated ${prettyDay(storedDay)}; its date can no longer be changed.`,
        );
    }
    assertBackdatable(day, { field, now: stamp, window });
    return target > stamp ? stamp : target;
}

module.exports = {
    TZ,
    FORMAT,
    DAY_FORMAT,
    NOON,
    // errors
    DateError,
    isDateError,
    handleDateError,
    // process
    pinProcessTimezone,
    // now
    nowMoment,
    nowBeirut,
    todayBeirut,
    requestNow,
    // wall-clock values
    isDay,
    dayOf,
    timeOf,
    combine,
    plusSeconds,
    addDays,
    bounds,
    monthOf,
    addMonths,
    // client dates and the rules
    parseClientDate,
    parseDay,
    backdateWindow,
    assertBackdatable,
    resolveNewDatetime,
    resolveEditedDatetime,
};
