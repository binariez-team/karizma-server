const pool = require("../config/database");
const { nowBeirut } = require("../utils/beirutTime");
const { ACTOR_COLUMNS, actorJoins } = require("./OrderActors");
const { searchDay, dayRange, pageOf, pageResult } = require("./HistorySearch");

// deliver_orders.approved_at (reports plan §7.2) is a manual migration, so it is only
// written once the column exists: an early deploy must never break approvals. The check
// runs on the first approval (not at load, so the model loads without a query). Only a
// "yes" is kept for the life of the process: a "no" or a failed check is asked again on
// the next approval, so approvals made after the ALTER are stamped without a restart
// (date audit D-17: they used to stay NULL until the server restarted).
let approvedAtCheck = null;
const hasApprovedAt = () => {
    if (!approvedAtCheck) {
        approvedAtCheck = pool
            .query(
                `/* rk:approve.has_approved_at */ SELECT 1 FROM information_schema.COLUMNS
                WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'deliver_orders'
                AND COLUMN_NAME = 'approved_at'`,
            )
            .then(([rows]) => {
                if (!rows.length) approvedAtCheck = null;
                return rows.length > 0;
            })
            .catch((error) => {
                approvedAtCheck = null;
                console.error("approved_at column check failed:", error.message);
                return false;
            });
    }
    return approvedAtCheck;
};

// Partial invoice match for all three deliver lists (Sent, Received, admin
// via AdminHistoryModel), so "5003" still finds 5003. \ % _ in the term are
// escaped so they match literally: \ is LIKE's default escape character, and
// mysql2 doubles it inside the quoted value, so LIKE receives the pattern
// exactly as built here.
const invoiceContains = (term) =>
    `%${String(term).replace(/[\\%_]/g, "\\$&")}%`;

// The date filters of the Sent and Received lists on the dispatch time: From / To
// (both inclusive) and the single day older client bundles send, each a Beirut day
// (HistorySearch; the controller's deliverCriteria has already refused a bad one).
const deliverDays = (criteria, params) => {
    const day = searchDay(criteria.order_date, "order_date");
    return (
        dayRange(
            "O.order_datetime",
            searchDay(criteria.start_date, "start_date"),
            searchDay(criteria.end_date, "end_date"),
            params,
        ) + dayRange("O.order_datetime", day, day, params)
    );
};

// the total of a paged deliver list: its FROM ... WHERE with the same params
const countOf = async (from, params) => {
    const [[{ total }]] = await pool.query(
        `SELECT COUNT(*) AS total ${from}`,
        params,
    );
    return total;
};

class UserHistory {
    // fetch deliver invoices sent
    // headers only — lines are loaded per invoice by fetchDeliverItems. Capped: the
    // newest `limit` rows from `offset`, or { rows, total, limit, offset } when the
    // screen sends paged: true (D-13, HistorySearch).
    static async fetchDeliverHistory(database_id, criteria) {
        const page = pageOf(criteria);
        let from = `FROM deliver_orders O
                INNER JOIN user_database U ON O.database_id = U.database_id
                ${actorJoins("O")}
				WHERE O.is_deleted = 0
				AND O.admin_id_fk = ? `;
        const params = [database_id];
        if (criteria.invoice_number) {
            from += ` AND O.invoice_number LIKE ?`;
            params.push(invoiceContains(criteria.invoice_number));
        }
        // the recipient (validated positive integer in the controller); ANDed
        // with admin_id_fk above, so it only narrows the caller's own sends
        if (criteria.user_id) {
            from += ` AND O.database_id = ?`;
            params.push(criteria.user_id);
        }
        from += deliverDays(criteria, params);

        const sql = `SELECT
                O.*,
                U.database_name AS first_name,
                DATE(O.order_datetime) AS order_date,
                ${ACTOR_COLUMNS}
            	${from}
        ORDER BY order_date DESC, O.invoice_number DESC, O.order_id DESC
        LIMIT ? OFFSET ?`;

        const [rows] = await pool.query(sql, [
            ...params,
            page.limit,
            page.offset,
        ]);
        return pageResult(page, rows, () => countOf(from, params));
    }

    // fetch received deliveries (headers only), capped and paged like the sent list
    static async fetchReceivedDeliveries(database_id, criteria) {
        const page = pageOf(criteria);
        let from = `FROM deliver_orders O
                INNER JOIN user_database U ON O.admin_id_fk = U.database_id
                ${actorJoins("O")}
				WHERE O.is_deleted = 0
                AND O.is_approved = 1
				AND O.database_id = ? `;
        const params = [database_id];
        if (criteria.invoice_number) {
            from += ` AND O.invoice_number LIKE ?`;
            params.push(invoiceContains(criteria.invoice_number));
        }
        // the sender (validated positive integer in the controller); ANDed
        // with database_id above, so it only narrows the caller's own receipts
        if (criteria.user_id) {
            from += ` AND O.admin_id_fk = ?`;
            params.push(criteria.user_id);
        }
        from += deliverDays(criteria, params);

        const sql = `SELECT
                O.*,
                U.database_name AS first_name,
                DATE(O.order_datetime) AS order_date,
                ${ACTOR_COLUMNS}
            	${from}
        ORDER BY order_date DESC, O.invoice_number DESC, O.order_id DESC
        LIMIT ? OFFSET ?`;

        const [rows] = await pool.query(sql, [
            ...params,
            page.limit,
            page.offset,
        ]);
        return pageResult(page, rows, () => countOf(from, params));
    }

    // Senders for the received list's user filter, taken from the same rows
    // that list shows (approved, not deleted, received by the caller) so every
    // option matches something, whether the sender is a user or the admin.
    static async fetchReceivedDeliverySenders(database_id) {
        const [rows] = await pool.query(
            `SELECT DISTINCT U.database_id, U.database_name
            FROM deliver_orders O
            INNER JOIN user_database U ON O.admin_id_fk = U.database_id
            WHERE O.is_deleted = 0
            AND O.is_approved = 1
            AND O.database_id = ?
            ORDER BY U.database_name, U.database_id`,
            [database_id]
        );
        return rows;
    }

    // fetch pending (headers only)
    static async fetchPendingInvoices(database_id) {
        let sql = `SELECT
                O.*,
                U.database_name AS first_name,
                DATE(O.order_datetime) AS order_date,
                ${ACTOR_COLUMNS}
            	FROM deliver_orders O
				INNER JOIN user_database U ON O.admin_id_fk = U.database_id
				${actorJoins("O")}
				WHERE O.is_deleted = 0
				AND O.is_approved = 0
				AND O.database_id = ?
				ORDER BY order_date DESC, O.invoice_number DESC`;

        const [rows] = await pool.query(sql, [database_id]);
        return rows;
    }

    // Lines of ONE delivery, shared by every deliver list (admin + user).
    // Readable by its sender (admin_id_fk) or its receiver (database_id), both
    // taken from the caller's token; `senderOnly` narrows it to the sender, as
    // the admin list is. Returns null for missing / deleted / someone else's
    // order so the controller can answer a uniform 404.
    static async fetchDeliverItems(order_id, database_id, senderOnly = false) {
        const [[order]] = await pool.query(
            `SELECT order_id FROM deliver_orders
            WHERE order_id = ? AND is_deleted = 0
            AND (admin_id_fk = ? OR (? = 0 AND database_id = ?))`,
            [order_id, database_id, senderOnly ? 1 : 0, database_id]
        );
        if (!order) return null;

        // Same JSON_OBJECT keys the lists used to embed: edit sends these back and
        // DeliverModel.update INSERTs them with SET ?, so an extra key would break
        // it. JSON also keeps unit_price a number (a plain DECIMAL is a string).
        const [rows] = await pool.query(
            `SELECT JSON_OBJECT('record_id', M.record_id, 'product_id', M.product_id, 'product_name', S.product_name, 'quantity', M.quantity, 'unit_price', M.unit_price) AS item
            FROM deliver_order_items M
            INNER JOIN products S ON S.product_id = M.product_id
            WHERE M.order_id_fk = ? AND M.is_deleted = 0
            ORDER BY M.record_id`,
            [order_id]
        );
        return rows.map((row) => row.item);
    }

    // `database_id` is the RECEIVING tenant and must come from the caller's token.
    // The sending tenant (`admin_id`) is read off the order, never accepted from the
    // caller — it selects whose inventory the opening cost basis is copied from.
    static async approvePendingInvoice(id, database_id) {
        const withApprovedAt = await hasApprovedAt();
        // One Beirut stamp for the whole approval (D-01, D-17): approved_at and every
        // receiver DELIVER row below carry the same time, never MySQL's clock (UTC on
        // production), so the receipt sits where the in-transit cut expects it.
        const approved_at = nowBeirut();
        const connection = await pool.getConnection();

        try {
            await connection.beginTransaction();

            // 1. Load the order and prove it is addressed to this tenant.
            // FOR UPDATE serialises concurrent approvals: the is_approved guard below
            // is only meaningful if two callers cannot both read the row as pending and
            // then both post the receipt.
            const [[check]] = await connection.query(
                `SELECT is_approved, is_deleted, database_id, admin_id_fk
                FROM deliver_orders WHERE order_id = ? FOR UPDATE`,
                [id],
            );

            // Same response for "does not exist" and "belongs to someone else", so the
            // endpoint cannot be used to probe for other tenants' order ids.
            if (!check || Number(check.database_id) !== Number(database_id)) {
                await connection.rollback();
                return { status: "error", message: "Order not found" };
            }

            const admin_id = check.admin_id_fk;

            // Compare truthily, not against 1: config/database.js casts every
            // TINYINT(1) to a JS boolean, so `is_approved === 1` is always false and
            // this guard never fired — approval was re-runnable and re-posted the
            // receipt (and its weighted-average cost merge) on every call.
            if (check.is_approved) {
                await connection.rollback();
                return { status: "error", message: "Already approved!" };
            }

            // 1.1 Check if the order is deleted
            // same TINYINT(1) -> boolean cast applies here
            if (check.is_deleted) {
                await connection.rollback();
                return { status: "error", message: "Order is deleted!" };
            }

            // 2. Approve order, stamped with the Beirut wall clock when the column exists
            if (withApprovedAt) {
                await connection.query(
                    `UPDATE deliver_orders SET is_approved = 1, approved_at = ? WHERE order_id = ?`,
                    [approved_at, id],
                );
            } else {
                await connection.query(
                    `UPDATE deliver_orders SET is_approved = 1 WHERE order_id = ?`,
                    [id],
                );
            }

            // 3. Fetch invoice items
            const [items] = await connection.query(
                `SELECT product_id, quantity, unit_price, avg_cost_usd
                FROM deliver_order_items
                WHERE order_id_fk = ? AND is_deleted = 0`,
                [id],
            );

            for (const record of items) {
                const incomingQty = Number(record.quantity);

                if (!(incomingQty > 0)) continue;

                // 4. The sender's cost basis for this product.
                // A transfer moves goods at the SENDER's cost, not at the price on the
                // delivery note. That price is a reference/selling figure and may carry a
                // margin; costing the receipt at it would book in more (or less) value
                // than the sender relieved, and since deliveries write no journal entries
                // there is nothing anywhere to absorb the difference. Using the sender's
                // cost keeps a transfer value-neutral for the group, and it makes a
                // delivery from user A at their cost of 10 blend into the receiver's pool
                // distinctly from user C's at 12 — which is the point of the model.
                //
                // Prefer the cost SNAPSHOTTED at dispatch (DeliverModel.senderCostFor):
                // approval can happen days later, and by then the sender may have bought
                // more stock at a different price. The goods should be valued at what they
                // cost when they left, not when the paperwork was signed.
                const snapshotCost = Number(record.avg_cost_usd) || 0;

                // Rows created before deliver_order_items.avg_cost_usd existed have no
                // snapshot, so fall back to the sender's live average for those.
                const [[senderInventory]] = await connection.query(
                    `SELECT unit_cost_usd,
                            avg_cost_usd,
                            grandwhole_price_usd,
                            whole_price_usd,
                            unit_price_usd
                     FROM inventory
                     WHERE database_id = ?
                       AND product_id_fk = ?
                       AND is_deleted = 0`,
                    [admin_id, record.product_id],
                );

                // mysql2 returns DECIMAL as a string, so '0.00' is truthy — `??` would
                // let a zero-cost sender seed a zero-cost pool, which then reports 100%
                // margin on every sale until something dilutes it. Fall back through the
                // sender's last known cost to the delivery price rather than accept 0.
                const senderAvg = Number(senderInventory?.avg_cost_usd) || 0;
                const senderUnitCost =
                    Number(senderInventory?.unit_cost_usd) || 0;
                const incomingUnitCost =
                    snapshotCost > 0
                        ? snapshotCost
                        : senderAvg > 0
                          ? senderAvg
                          : senderUnitCost > 0
                            ? senderUnitCost
                            : Number(record.unit_price) || 0;

                // 5. Lock the receiver's row for the whole read-modify-write, so a
                // concurrent receipt of the same product cannot discard this blend.
                const [[inventory]] = await connection.query(
                    `SELECT avg_cost_usd
                 FROM inventory
                 WHERE product_id_fk = ?
                   AND database_id = ?
                   AND is_deleted = 0
                 FOR UPDATE`,
                    [record.product_id, database_id],
                );

                // 5.1 Create inventory if missing — first receipt opens the pool at the
                // sender's cost. Selling prices are seeded from the sender too; the user
                // can change them afterwards.
                if (!inventory) {
                    await connection.query(`INSERT INTO inventory SET ?`, {
                        product_id_fk: record.product_id,
                        database_id,
                        unit_cost_usd: incomingUnitCost,
                        avg_cost_usd: incomingUnitCost,
                        grandwhole_price_usd:
                            senderInventory?.grandwhole_price_usd ?? 0,
                        whole_price_usd: senderInventory?.whole_price_usd ?? 0,
                        unit_price_usd: senderInventory?.unit_price_usd ?? 0,
                    });
                } else {
                    // 6. Get current quantity BEFORE the DELIVER row is inserted below,
                    // or the incoming units would be counted on both sides of the blend.
                    const [[qtyRow]] = await connection.query(
                        `SELECT COALESCE(SUM(quantity), 0) AS quantity
                     FROM inventory_transactions
                     WHERE product_id_fk = ?
                       AND database_id = ?
                       AND is_deleted = 0`,
                        [record.product_id, database_id],
                    );

                    const currentQty = Math.max(Number(qtyRow.quantity), 0);
                    const currentAvgCost = Number(inventory.avg_cost_usd) || 0;

                    // 7. Blend. No special case is needed for an empty pool: with
                    // currentQty = 0 this reduces to exactly incomingUnitCost, and
                    // incomingQty is guaranteed > 0 above, so the divisor is never 0.
                    // An empty pool therefore reopens at the sender's cost, identical to
                    // the first-receipt branch above.
                    const newAvgCost =
                        (currentQty * currentAvgCost +
                            incomingQty * incomingUnitCost) /
                        (currentQty + incomingQty);

                    // Round to the stored scale before persisting — avg_cost_usd is
                    // DECIMAL(10,2), and the guard should see the value that lands.
                    const rounded = Math.round(newAvgCost * 100) / 100;
                    if (
                        !Number.isFinite(rounded) ||
                        rounded < 0 ||
                        rounded > 99999999.99
                    )
                        continue;

                    // 8. Update inventory avg cost
                    await connection.query(
                        `UPDATE inventory
                     SET avg_cost_usd = ?,
                     unit_cost_usd = ?
                     WHERE product_id_fk = ?
                       AND database_id = ?`,
                        [
                            rounded,
                            incomingUnitCost,
                            record.product_id,
                            database_id,
                        ],
                    );
                }

                // 10. Insert inventory transaction, at the approval time
                await connection.query(
                    `INSERT INTO inventory_transactions
                 (product_id_fk, database_id, quantity, transaction_type, order_id_fk, transaction_datetime)
                 VALUES (?, ?, ?, 'DELIVER', ?, ?)`,
                    [record.product_id, database_id, incomingQty, id, approved_at],
                );
            }

            await connection.commit();

            return {
                status: "success",
                message: "Invoice approved successfully!",
            };
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    //fetch transfer history
    static async fetchUserMoneyTransferHistory(database_id, criteria) {
        let sql = ` SELECT
        jv.journal_id,
        jv.journal_number,
        jv.journal_date as payment_date,
        jv.total_value
        FROM journal_vouchers jv
        WHERE jv.database_id = ? AND jv.journal_description = 'Transfer'
        AND jv.is_deleted = 0`;
        const params = [database_id];
        if (criteria.payment_number) {
            sql += ` AND jv.journal_number = ?`;
            params.push(criteria.payment_number);
        }
        // one Beirut day (HistorySearch)
        const day = searchDay(criteria.payment_date, "payment_date");
        sql += dayRange("jv.journal_date", day, day, params);
        sql += ` ORDER BY payment_date DESC, jv.journal_number DESC`;

        const [transfers] = await pool.query(sql, params);
        return transfers;
    }
}

module.exports = UserHistory;
// one escaper for every deliver search, so the screens can't match differently
module.exports.invoiceContains = invoiceContains;
