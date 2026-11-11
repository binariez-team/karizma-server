const pool = require("../config/database");

// ##############################################################################################
// ####################### document numbers from a sequence row (2026-11-03) ####################
// PAY#### (customer payments, checkout payments, return refunds) and REC#### (supplier
// payments, purchase payments) used to be MAX()+1 over journal_vouchers with no lock, so
// two saves at the same moment read the same MAX and both wrote that number. Now each
// prefix has one row in number_sequences, and nextNumber() takes the next number with
//     UPDATE number_sequences SET last_number = LAST_INSERT_ID(last_number + 1) WHERE prefix = ?
// inside the caller's transaction, on its connection (mysql2 returns the value as the
// result's insertId). The row stays locked until that transaction commits or rolls back:
// numbering of the same prefix is serialised (other prefixes and tables are not), and a
// rollback hands the number back. Numbers stay global across tenants, formatted as before.
//
// The row is one lock for every tenant, so whatever a caller does between the number and
// its COMMIT delays every other save of that prefix. So callers:
// - take the number in the last block of their transaction (only payment vouchers and
//   their journal lines follow it);
// - make no pool.query (Accounts / Customer lookups) after it: the lock holder must never
//   wait for a second pool connection while the transactions queued behind it hold theirs;
// - run nothing after it that can wait on another row (SellOrders.addOrder converts its
//   quotation first).
// A prefix that adopts this later must keep to the same rules: see "Later: other document
// numbers" in docs/payment-numbers-2026-11-03.md (client repo).
//
// Migration (run manually: section G of docs/reports-v2/production-migrations.sql in the
// client repo, explained in docs/payment-numbers-2026-11-03.md):
// CREATE TABLE IF NOT EXISTS number_sequences (
//     prefix      VARCHAR(10)  NOT NULL,
//     last_number INT UNSIGNED NOT NULL,   -- not last_value: reserved since MySQL 8.0.2
//     PRIMARY KEY (prefix)
// ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
// + one row per prefix, seeded with today's MAX (re-runnable, never lowers a row).
//
// - Missing table or row (the server went out before the migration): today's MAX()+1 on
//   the caller's connection, checked again after RECHECK_MS. Any other error is thrown.
// - A row behind the data (numbers written by the old server after the seed): before a
//   prefix is first numbered from its row in this process — and again whenever the row
//   comes back after being missing — the row is raised to the MAX in journal_vouchers and
//   to every number this process handed out by MAX()+1 (in-flight ones awaited first).
//   Plain reads on the pool: never a locking read of journal_vouchers, never per call.
//   So a PAY/REC number written OUTSIDE this helper after that moment is not seen, and
//   the row hands it out again: an old (MAX()+1) server still running, a manual INSERT,
//   journal_vouchers restored from a backup without a restart. The old and the new server
//   must not overlap (stop the old one first). Several processes running this code share
//   the row safely; only the pre-migration fallback window is accounted per process.
// - Another prefix adopts this by adding its MAX()+1 query below and seeding its row.

// Today's MAX()+1 query of each prefix, unchanged: the fallback, and what a re-sync reads
const SEQUENCES = Object.freeze({
    PAY: `SELECT IFNULL(MAX(CAST(SUBSTRING(journal_number , 4) AS UNSIGNED)), 1000) + 1 AS number FROM journal_vouchers jv where journal_number like 'PAY%'`,
    REC: `SELECT IFNULL(MAX(CAST(SUBSTRING(journal_number , 4) AS UNSIGNED)), 1000) + 1 AS number FROM journal_vouchers jv where journal_number like 'REC%'`,
});

const SQL = {
    next: `UPDATE number_sequences SET last_number = LAST_INSERT_ID(last_number + 1) WHERE prefix = ?`,
    row: `SELECT last_number FROM number_sequences WHERE prefix = ?`,
    resync: `UPDATE number_sequences SET last_number = GREATEST(last_number, ?) WHERE prefix = ?`,
};

// How long a missing table or row is believed before it is looked for again
const RECHECK_MS = 60 * 1000;

const format = (prefix, number) =>
    `${prefix}${number.toString().padStart(4, "0")}`;

// Per prefix, for the life of the process. mode: null (not synced yet), "sequence" or
// "fallback"; pending: this process's MAX()+1 queries still running; fallbackHigh: the
// highest number they handed out.
const states = new Map();
const stateOf = (prefix) => {
    if (!states.has(prefix)) {
        states.set(prefix, {
            mode: null,
            recheckAt: 0,
            syncing: null,
            pending: new Set(),
            fallbackHigh: 0,
        });
    }
    return states.get(prefix);
};

const useFallback = (prefix, state, reason) => {
    if (state.mode !== "fallback") {
        console.warn(
            `number_sequences: ${reason}, ${prefix} numbered by MAX()+1`,
        );
    }
    state.mode = "fallback";
    state.recheckAt = Date.now() + RECHECK_MS;
};

const sync = async (prefix, state) => {
    await Promise.allSettled([...state.pending]);
    let rows;
    try {
        [rows] = await pool.query(SQL.row, [prefix]);
    } catch (error) {
        if (error.code !== "ER_NO_SUCH_TABLE") throw error;
        return useFallback(prefix, state, "table missing");
    }
    if (rows.length === 0) {
        return useFallback(prefix, state, `no ${prefix} row`);
    }

    const [[{ number }]] = await pool.query(SEQUENCES[prefix]);
    await pool.query(SQL.resync, [
        Math.max(Number(number) - 1, state.fallbackHigh),
        prefix,
    ]);
    state.mode = "sequence";
};

// The next number of `prefix` ("PAY" → "PAY15100"), taken in the transaction open on
// `connection`. From here until that transaction ends, the caller holds the prefix's row.
const nextNumber = async (connection, prefix) => {
    if (!Object.prototype.hasOwnProperty.call(SEQUENCES, prefix)) {
        throw new Error(`No number sequence for ${prefix}`);
    }
    const state = stateOf(prefix);
    if (
        state.syncing ||
        state.mode === null ||
        (state.mode === "fallback" && Date.now() >= state.recheckAt)
    ) {
        state.syncing ??= sync(prefix, state).finally(() => {
            state.syncing = null;
        });
        await state.syncing;
    }

    if (state.mode === "sequence") {
        try {
            const [result] = await connection.query(SQL.next, [prefix]);
            if (result.affectedRows === 1) {
                if (
                    !Number.isSafeInteger(result.insertId) ||
                    result.insertId < 1
                ) {
                    throw new Error(
                        `number_sequences returned no ${prefix} number`,
                    );
                }
                return format(prefix, result.insertId);
            }
            useFallback(prefix, state, `no ${prefix} row`);
        } catch (error) {
            if (error.code !== "ER_NO_SUCH_TABLE") throw error;
            useFallback(prefix, state, "table missing");
        }
    }

    // fallback: today's query, in the caller's transaction
    const numbered = connection
        .query(SEQUENCES[prefix])
        .then(([[{ number }]]) => {
            state.fallbackHigh = Math.max(state.fallbackHigh, Number(number));
            return number;
        });
    state.pending.add(numbered);
    try {
        return format(prefix, await numbered);
    } finally {
        state.pending.delete(numbered);
    }
};

module.exports = { nextNumber, SEQUENCES, RECHECK_MS };
