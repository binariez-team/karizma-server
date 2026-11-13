const pool = require("../config/database");
const Accounts = require("./AccountsModel");
const Payment = require("./PaymentModel");
const { stampActors, ACTOR_COLUMNS, actorJoins } = require("./OrderActors");
const {
    nowBeirut,
    resolveNewDatetime,
    resolveEditedDatetime,
} = require("../utils/beirutTime");
const { nextNumber } = require("./NumberSequence");
const { refundOfReturn } = require("./ReturnRefund");
const { AppError } = require("../middleware/errorHandler");

// ##############################################################################################
// ####################### dates (date audit 2026-10-25) ########################################
// - One stamp per request: the return, its voucher and lines, its stock rows and its
//   refund all take the same order_datetime (D-21: the refund used to read the clock a
//   second time).
// - Create (Q3, Q4): the picked day must lie from the first day of last month to today;
//   today → now, a past day → 12:00:00 (the return page has no time picker). Refusals
//   are 400 BAD_DATE naming order_datetime.
// - Edit (Q5): same day → the stored date and time; another day → that day at the stored
//   time, or the time picked in the edit dialog (it has one). Only a change is checked
//   against the window, and a return dated before it keeps its date.
// - Stock rows (D-01, D-09): RETURN and REVERSERETURN rows carry the return's datetime,
//   its order_id (order_id_fk) and its RET number (transaction_notes). An edit replaces
//   the return's own RETURN rows. Invariant: a return's linked RETURN rows are its
//   current lines; every other row of it (unlinked rows written before 2026-10-25, and
//   the linked REVERSERETURN rows that cancel them) nets to zero.
// - Delete (Q6): the units leave again at the return's own datetime, the day its money
//   is removed from (D-10).
// - Refund (Q8): the "Payment Returned" voucher written with a return names it in
//   journal_vouchers.reference_number and is kept on the return's datetime and customer
//   by every edit, voucher and lines together. Which refund follows which return is the
//   link rule of models/ReturnRefund.js (number, customer and datetime): a deleted
//   return's number is handed out again, and the new return must not adopt the refund
//   the old one left behind. A delete removes the refund only when asked to
//   (refund=delete); otherwise it stays, and the Returned Payments page manages it.

// Raw body ids reach `?`, where mysql2 renders a JSON object as SQL: {"is_deleted":0}
// -> `is_deleted` = 0, which turns e.g. the per-product cost UPDATE into one matching
// every product of the tenant. Only whole-number ids pass.
const isId = (v) =>
    (typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v))) &&
    Number.isSafeInteger(Number(v)) &&
    Number(v) > 0;
const assertItemIds = (items) => {
    if (!Array.isArray(items) || !items.every((item) => isId(item?.product_id)))
        throw new Error("Every item needs a valid product.");
};

class ReturnModel {
    /**
     * Move the value of returned goods into or out of the weighted average.
     *
     * `direction` is +1 when goods come back from the customer (a RETURN) and -1 when
     * that return is undone (a REVERSERETURN, on edit or delete). Value in and value
     * out use the same per-line cost, so a return is reversible without leaking even
     * if the pool's average has moved in between — which it has on 44% of the return
     * lines currently in the database.
     *
     * Must be called BEFORE the matching inventory_transactions rows are written: the
     * blend has to see the quantity on hand without the units being moved.
     *
     * `lines` need `product_id`, `quantity` and `avg_cost` (falling back to
     * `unit_cost`, exactly as ReportModel.getReturns:76 does when it prices a return).
     */
    static async applyReturnCost(connection, database_id, lines, direction) {
        // one product can appear on two lines of the same return — blend it once
        const perProduct = new Map();
        for (const line of lines) {
            const qty = Number(line.quantity) || 0;
            const cost =
                Number(line.avg_cost) || Number(line.unit_cost) || 0;
            if (!(qty > 0) || !(cost > 0)) continue;
            const acc = perProduct.get(line.product_id) || { qty: 0, value: 0 };
            acc.qty += qty;
            acc.value += qty * cost;
            perProduct.set(line.product_id, acc);
        }

        // ascending product order keeps the lock order deterministic and matching the
        // other cost paths, so they cannot deadlock against each other
        for (const product_id of [...perProduct.keys()].sort((a, b) => a - b)) {
            const { qty, value } = perProduct.get(product_id);

            const [[inventoryRow]] = await connection.query(
                `SELECT avg_cost_usd FROM inventory
				WHERE product_id_fk = ? AND database_id = ? AND is_deleted = 0
				FOR UPDATE`,
                [product_id, database_id],
            );
            if (!inventoryRow) continue;

            const [[qtyRow]] = await connection.query(
                `SELECT COALESCE(SUM(quantity), 0) AS quantity
				FROM inventory_transactions
				WHERE product_id_fk = ? AND database_id = ? AND is_deleted = 0`,
                [product_id, database_id],
            );

            // mysql2 returns DECIMAL and SUM() over INT as strings — coerce first.
            const currentAvgCost = Number(inventoryRow.avg_cost_usd) || 0;
            // Sales are not stock-checked, so on-hand can be negative; clamp before it
            // reaches the divisor.
            const currentQty = Math.max(Number(qtyRow.quantity), 0);

            const newQty = currentQty + direction * qty;
            const newValue = currentQty * currentAvgCost + direction * value;

            // Nothing left to carry an average (the reversal empties or oversells the
            // pool), or the pool is worth less than what is being taken out: leave the
            // average alone rather than storing a negative or a zero. Zero is not
            // neutral — PurchaseModel:123 reads a 0.00 average as "never calculated".
            if (!(newQty > 0) || !(newValue > 0)) continue;

            const newAvgCost =
                currentQty === 0 || currentAvgCost === 0
                    ? value / qty
                    : newValue / newQty;

            // Round to the stored scale before the range check — avg_cost_usd is
            // DECIMAL(10,2), so the guard should see the value that actually lands.
            const rounded = Math.round(newAvgCost * 100) / 100;
            if (
                !Number.isFinite(rounded) ||
                rounded < 0.01 ||
                rounded > 99999999.99
            )
                continue;

            await connection.query(
                `UPDATE inventory SET avg_cost_usd = ?
				WHERE product_id_fk = ? AND database_id = ? AND is_deleted = 0`,
                [rounded, product_id, database_id],
            );
        }
    }

    // `user_id` is the caller's users.user_id (token), recorded as the preparer.
    // `now`: the request's Beirut stamp (requestNow).
    static async addReturn(
        database_id,
        order,
        items,
        payment,
        user_id,
        now = nowBeirut(),
    ) {
        // Read before the connection is taken: a pool query made while holding one
        // waits for a second connection (ten saves at once would each hold one and
        // wait forever), and none may follow the refund's PAY number
        // (models/NumberSequence.js)
        const [_4111] = await Accounts.getIdByAccountNumber("4111");
        const [_7011] = await Accounts.getIdByAccountNumber("7011");
        // the refund's two, when one is paid with the return
        const [_531] = payment
            ? await Accounts.getIdByAccountNumber("531")
            : [];
        const [_413] = payment
            ? await Accounts.getIdByAccountNumber("413")
            : [];

        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();
            assertItemIds(items);

            // Q3/Q4: the picked day, inside the window; now today, 12:00:00 on a past day
            order.order_datetime = resolveNewDatetime(order.order_datetime, {
                field: "order_datetime",
                now,
            });

            // The refund's customer, the return's own: one of this tenant's live
            // customers (another tenant's would get the payment), whose name goes on
            // its money line. Checked before anything is written.
            let refundCustomer = null;
            if (payment) {
                [[refundCustomer]] = await connection.query(
                    `SELECT account_id, name FROM accounts
                    WHERE account_id = ? AND database_id = ? AND is_customer = 1 AND is_deleted = 0`,
                    [order.customer_id, database_id],
                );
                if (!refundCustomer) throw new AppError("Customer not found", 404);
            }

            // generate invoice_number
            let [[{ number }]] = await connection.query(
                `SELECT IFNULL(MAX(CAST(SUBSTRING(invoice_number, 4) AS UNSIGNED)), 1000) + 1 AS number FROM return_orders`,
            );
            order.invoice_number = `RET${number.toString().padStart(4, "0")}`;

            //insert transactions to new journal_items approch
            let query = `INSERT INTO journal_vouchers (database_id, journal_date, journal_number,journal_description, total_value) VALUES (?, ?, ?, ?, ?)`;
            const [journal_voucher] = await connection.query(query, [
                database_id,
                order.order_datetime,
                order.invoice_number,
                "Return",
                order.total_amount,
            ]);
            order.journal_voucher_id = journal_voucher.insertId;

            const firstItem = {
                database_id: database_id,
                journal_id_fk: journal_voucher.insertId,
                journal_date: order.order_datetime,
                account_id_fk: _4111.id,
                reference_number: order.reference_number,
                partner_id_fk: order.customer_id,

                debit: 0,
                credit: order.total_amount,
            };

            await connection.query(
                `INSERT INTO journal_items SET ?`,
                firstItem,
            );

            const secondItem = {
                database_id: database_id,
                journal_id_fk: journal_voucher.insertId,
                journal_date: order.order_datetime,
                account_id_fk: _7011.id,
                reference_number: order.reference_number,
                partner_id_fk: null,
                debit: order.total_amount,
                credit: 0,
            };

            await connection.query(
                `INSERT INTO journal_items SET ?`,
                secondItem,
            );

            //add database_id to order
            order.database_id = database_id;
            // `order` is the request body: the preparer comes from the token only
            stampActors(order, user_id, null);

            //insert order
            const [result] = await connection.query(
                `INSERT INTO return_orders SET ?`,
                order,
            );
            let order_id = result.insertId;

            let invoice_map = Array.from(items).map(function (item) {
                return [
                    order_id,
                    item.product_id,
                    item.quantity,
                    item.unit_price,
                    item.price_type,
                    item.unit_cost,
                    item.avg_cost,
                    item.quantity * item.unit_price,
                ];
            });
            //insert order_items
            await connection.query(
                `INSERT INTO return_order_items (order_id, product_id, quantity, unit_price, price_type, unit_cost, avg_cost, total_price) VALUES ?`,
                [invoice_map],
            );

            // ##############################################################################################
            // ####################### blend the returned goods back into the pool ##########################
            // Returned units are an inflow and have to be valued. Because inventory holds no
            // value column — stock value is derived as SUM(inventory_transactions.quantity) *
            // avg_cost_usd — simply adding quantity already books the units in at TODAY's
            // average. That is only right when the line's recorded avg_cost happens to equal
            // today's average, so blend explicitly at the recorded cost instead: it is the same
            // number ReportModel.getReturns:76 publishes as the cost of the return, and the two
            // must agree or the stock value and the P&L describe different events.
            //
            // Doing it explicitly is also what makes the return REVERSIBLE: editReturn and
            // deleteReturn now remove exactly this value back out, so an edit or a delete after
            // the average has moved no longer leaks.
            //
            // Read before the RETURN rows are inserted below, so the blend runs against the
            // quantity on hand WITHOUT the returned units.
            await ReturnModel.applyReturnCost(connection, database_id, items, 1);

            // modify qty for stock managed items

            if (items.length > 0) {
                let queries = "";
                let product_id = null;
                let quantity = null;
                let params = [];
                items.forEach((element) => {
                    product_id = element["product_id"];
                    quantity = element["quantity"];
                    params = params.concat([
                        product_id,
                        database_id,
                        quantity,
                        order.order_datetime,
                        order_id,
                        order.invoice_number,
                    ]);
                    //add order_items to inventory transactions: the return's datetime,
                    //linked to it (D-01, D-09)
                    queries += `INSERT INTO inventory_transactions (product_id_fk, database_id, quantity, transaction_type, transaction_datetime, order_id_fk, transaction_notes) VALUES (?, ?, ?, 'RETURN', ?, ?, ?);`;
                });
                await connection.query(queries, params);
            }

            if (payment) {
                // the refund is paid with the return: its datetime and its customer,
                // never the body's payment_date or customer_id, and it names the return
                // so it can follow it (Q8). Cash only (the return page has no Whish);
                // the controller has checked the amount, and the customer was checked
                // above (refundCustomer).
                payment.payment_date = order.order_datetime;

                let payment_number = await nextNumber(connection, "PAY");

                //insert to vouchers and journal_items
                let query = `INSERT INTO journal_vouchers ( database_id, journal_number, journal_date, journal_description, journal_notes, reference_number, total_value) VALUES (?, ?, ?, ?, ?, ?, ?)`;
                const [journal_voucher] = await connection.query(query, [
                    database_id,
                    payment_number,
                    payment.payment_date,
                    Payment.RETURNED_PAYMENT,
                    "531",
                    order.invoice_number,
                    payment.amount,
                ]);

                const firstItem = {
                    journal_id_fk: journal_voucher.insertId,
                    journal_date: payment.payment_date,
                    account_id_fk: _531.id,
                    database_id: database_id,
                    partner_id_fk: null,

                    debit: 0,
                    credit: payment.amount,
                    // the name on the money line, as payments carry it (Cash history)
                    notes: refundCustomer.name,
                };

                await connection.query(
                    `INSERT INTO journal_items SET ?`,
                    firstItem,
                );

                const secondItem = {
                    journal_id_fk: journal_voucher.insertId,
                    journal_date: payment.payment_date,
                    account_id_fk: _413.id,
                    partner_id_fk: refundCustomer.account_id,
                    database_id: database_id,
                    debit: payment.amount,
                    credit: 0,
                };
                await connection.query(
                    `INSERT INTO journal_items SET ?`,
                    secondItem,
                );
            }

            await connection.commit();
            return { order: order_id };
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    // edit return — `user_id` is the caller's users.user_id (token), recorded as the
    // last editor; `now`: the request's Beirut stamp (requestNow)
    static async editReturn(database_id, order, items, user_id, now = nowBeirut()) {
        // Read before the connection is taken, as addReturn does: a pool query made
        // while holding it (and the row locks taken below) waits for a second one
        const [_4111] = await Accounts.getIdByAccountNumber("4111");
        const [_7011] = await Accounts.getIdByAccountNumber("7011");
        const [_413] = await Accounts.getIdByAccountNumber("413");

        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            let order_id = order.order_id;
            if (!isId(order_id)) throw new Error("Order not found");
            assertItemIds(items);

            //check existing order for user
            let [[orderCheck]] = await connection.query(
                `SELECT * FROM return_orders WHERE order_id = ? AND database_id = ?`,
                [order_id, database_id],
            );
            if (!orderCheck) throw new Error("Order not found");

            // Q5: the stored date and time unless the day (or the picked time) changed;
            // a change must stay inside the window (Q3). Refused before any write.
            const order_datetime = resolveEditedDatetime(
                order.order_datetime,
                orderCheck.order_datetime,
                { field: "order_datetime", now, withTime: true },
            );

            // fix invoice number
            order.invoice_number = `RET${order.invoice_number.padStart(
                4,
                "0",
            )}`;

            // the refund paid with this return (the link rule, on the stored row: its
            // number, customer and datetime), moved with it below (Q8)
            const refund = await refundOfReturn(
                connection,
                database_id,
                orderCheck.order_id,
            );
            // A return moved to another customer takes its refund along (it used to stay
            // on the old customer's balance): the new customer must be one of this
            // tenant's live customers, whose name the refund's money line carries.
            // Checked before anything is written.
            let refundCustomer = null;
            if (
                refund &&
                Number(order.customer_id) !== Number(orderCheck.customer_id)
            ) {
                const [[customer]] = isId(order.customer_id)
                    ? await connection.query(
                          `SELECT account_id, name FROM accounts
                          WHERE account_id = ? AND database_id = ? AND is_customer = 1 AND is_deleted = 0`,
                          [order.customer_id, database_id],
                      )
                    : [[]];
                if (!customer) throw new AppError("Customer not found", 404);
                refundCustomer = customer;
            }

            // update inventory qty for deleted items
            let inventoryQueries = "";
            let inventoryParams = [];
            let product_id = null;
            let quantity = null;

            // Take the ORIGINAL lines' value back out at the cost they came in at, before
            // anything is deleted or re-inserted. Reversing at today's average instead
            // would leak quantity * (today_avg - recorded_cost) on every edit — 44% of
            // live return lines already sit on a moved average.
            const [oldLines] = await connection.query(
                `SELECT product_id, quantity, avg_cost, unit_cost
				FROM return_order_items WHERE order_id = ?`,
                [order_id],
            );
            await ReturnModel.applyReturnCost(
                connection,
                database_id,
                oldLines,
                -1,
            );

            // Take the old lines' units back out. The return's own RETURN rows are
            // replaced, as a sale edit replaces its SALE rows (D-09). A return saved before
            // its rows were linked has none: its unlinked rows are cancelled instead, by
            // linked REVERSERETURN rows at its stored datetime (Q6), which stay.
            const [ownRows] = await connection.query(
                `DELETE FROM inventory_transactions WHERE order_id_fk = ? AND transaction_type = 'RETURN' AND database_id = ?`,
                [order_id, database_id],
            );
            if (ownRows.affectedRows === 0) {
                // REVERSERETURN cancels a RETURN, so it must carry the opposite sign.
                // Every reader sums `quantity` as stored (AdminStockModel.js:44,
                // UserStockModel.js:35, ReportModel.js:19) — none of them flip the sign,
                // so a positive row here would add the returned stock a second time.
                await connection.query(
                    `INSERT INTO inventory_transactions (product_id_fk, database_id, transaction_type, transaction_datetime, quantity, order_id_fk, transaction_notes) SELECT product_id, ?, 'REVERSERETURN', ?, -quantity, ?, ? FROM return_order_items WHERE order_id = ?`,
                    [
                        database_id,
                        orderCheck.order_datetime,
                        order_id,
                        orderCheck.invoice_number,
                        order_id,
                    ],
                );
            }
            // ...then blend the replacement lines in, at their own recorded cost. Reading
            // on-hand here sees the old units already taken out, which is correct: the
            // old lines are gone by this point.
            await ReturnModel.applyReturnCost(connection, database_id, items, 1);

            //add order_items to inventory transactions: the return's (new) datetime,
            //linked to it (D-01, D-09)
            items.forEach((element) => {
                product_id = element.product_id;
                quantity = element.quantity;
                // update inventory
                // parameterized: values were interpolated into SQL with multipleStatements on
                inventoryParams.push(
                    product_id,
                    database_id,
                    quantity,
                    order_datetime,
                    order_id,
                    order.invoice_number,
                );
                inventoryQueries += `INSERT INTO inventory_transactions (product_id_fk, database_id, transaction_type, quantity, transaction_datetime, order_id_fk, transaction_notes) VALUES (?, ?, 'RETURN', ?, ?, ?, ?);`;
            });
            await connection.query(inventoryQueries, inventoryParams);

            //delete voucher and items
            let deleteVoucherQuery = `DELETE FROM journal_vouchers WHERE journal_id = ?`;
            await connection.query(
                deleteVoucherQuery,
                orderCheck.journal_voucher_id,
            );

            let deleteJournalItemsQuery = `DELETE FROM journal_items WHERE journal_id_fk = ?`;
            await connection.query(
                deleteJournalItemsQuery,
                orderCheck.journal_voucher_id,
            );

            // delete old items
            let deleteItemsQuery = `DELETE FROM return_order_items WHERE order_id = ?`;
            await connection.query(deleteItemsQuery, order_id);

            // delete old invoice
            let deleteOrderQuery = `DELETE FROM return_orders WHERE order_id = ?`;
            await connection.query(deleteOrderQuery, order_id);

            // insert the new order

            // the date resolved above (Q5)
            order.order_datetime = order_datetime;

            //insert transactions to new journal_items approch
            let query = `INSERT INTO journal_vouchers (database_id, journal_date, journal_number,journal_description, total_value) VALUES (?, ?, ?, ?, ?)`;
            const [journal_voucher] = await connection.query(query, [
                database_id,
                order.order_datetime,
                order.invoice_number,
                "Return",
                order.total_amount,
            ]);
            order.journal_voucher_id = journal_voucher.insertId;

            const firstItem = {
                database_id: database_id,
                journal_id_fk: journal_voucher.insertId,
                journal_date: order.order_datetime,
                account_id_fk: _4111.id,
                reference_number: order.reference_number,
                partner_id_fk: order.customer_id,

                debit: 0,
                credit: order.total_amount,
            };

            await connection.query(
                `INSERT INTO journal_items SET ?`,
                firstItem,
            );

            const secondItem = {
                database_id: database_id,
                journal_id_fk: journal_voucher.insertId,
                journal_date: order.order_datetime,
                account_id_fk: _7011.id,
                reference_number: order.reference_number,
                partner_id_fk: null,

                debit: order.total_amount,
                credit: 0,
            };

            await connection.query(
                `INSERT INTO journal_items SET ?`,
                secondItem,
            );

            //add database_id to order
            order.database_id = database_id;
            // `order` is the request body and the row was deleted above: carry the
            // preparer over from the stored row, the editor is the caller
            stampActors(order, orderCheck.created_by_user_id ?? null, user_id);

            // insert query
            const [result] = await connection.query(
                `INSERT INTO return_orders SET ?`,
                order,
            );

            let invoice_map = Array.from(items).map(function (item) {
                return [
                    order_id,
                    item.product_id,
                    item.quantity,
                    item.unit_price,
                    item.price_type,
                    item.unit_cost,
                    item.avg_cost,
                    item.quantity * item.unit_price,
                ];
            });

            const [new_order] = await connection.query(
                `INSERT INTO return_order_items (order_id, product_id, quantity,  unit_price, price_type, unit_cost, avg_cost, total_price ) VALUES ?`,
                [invoice_map],
            );

            // Q8: the refund moves with the return — its voucher and both lines take the
            // return's datetime, and it names the return (an old one is named from now
            // on); moved to another customer, its 413 line takes that partner and its
            // money line that name. Its amount and money account stay.
            if (refund) {
                const refund_id = refund.journal_id;
                await connection.query(
                    `UPDATE journal_vouchers SET journal_date = ?, reference_number = ? WHERE journal_id = ? AND database_id = ?`,
                    [order_datetime, order.invoice_number, refund_id, database_id],
                );
                await connection.query(
                    `UPDATE journal_items SET journal_date = ? WHERE journal_id_fk = ?`,
                    [order_datetime, refund_id],
                );
                if (refundCustomer) {
                    await connection.query(
                        `UPDATE journal_items SET partner_id_fk = ? WHERE journal_id_fk = ? AND account_id_fk = ?`,
                        [refundCustomer.account_id, refund_id, _413.id],
                    );
                    await connection.query(
                        `UPDATE journal_items SET notes = ? WHERE journal_id_fk = ? AND account_id_fk != ?`,
                        [refundCustomer.name, refund_id, _413.id],
                    );
                }
            }

            await connection.commit();
            return new_order.insertId;
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }
    // fetch a single return order shaped like a sell invoice (for the result dialog)
    static async getAddedOrderById(order_id, database_id) {
        const [[order]] = await pool.query(
            `SELECT
                A.name AS customer_name,
                A.phone AS customer_phone,
                A.address AS customer_address,
                RO.*,
                DATE(RO.order_datetime) AS order_date,
                ${ACTOR_COLUMNS},
                JSON_ARRAYAGG(JSON_OBJECT('order_item_id', M.order_item_id, 'product_id', M.product_id, 'product_name', S.product_name, 'quantity', M.quantity, 'price_type', M.price_type,'unit_cost', M.unit_cost, 'unit_price', M.unit_price, 'total_price', M.total_price)) items
            FROM return_orders RO
            INNER JOIN return_order_items M ON RO.order_id = M.order_id
            INNER JOIN products S ON S.product_id = M.product_id
            INNER JOIN accounts  A ON RO.customer_id = A.account_id
            ${actorJoins("RO")}
            WHERE RO.is_deleted = 0 AND RO.order_id = ? AND RO.database_id = ?
            GROUP BY RO.order_id`,
            [order_id, database_id],
        );
        return order;
    }

    // GET /return/:order_id/refund, asked before a delete: { refund } (null when the
    // return has none; ReturnRefund.refundOfReturn), or null when the return is not a
    // live one of this tenant.
    static async getReturnRefund(database_id, order_id) {
        const [[found]] = await pool.query(
            `SELECT order_id FROM return_orders WHERE order_id = ? AND database_id = ? AND is_deleted = 0`,
            [order_id, database_id],
        );
        if (!found) return null;
        return { refund: await refundOfReturn(pool, database_id, order_id) };
    }

    // `deleteRefund`: the user chose to delete the return's refund with it
    // (refund=delete); otherwise the refund stays, as it always did (older apps send no
    // choice), and is managed on the Returned Payments page. `refundId`: the refund the
    // user was shown (refund_id), or null (not said): when the return's refund is no
    // longer that one (deleted or replaced since), nothing is deleted (409).
    static async deleteReturn(
        database_id,
        order_id,
        deleteRefund = false,
        refundId = null,
    ) {
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            //check existing order for user
            let [[orderCheck]] = await connection.query(
                `
				SELECT * FROM return_orders WHERE order_id = ? AND database_id = ?`,
                [order_id, database_id],
            );
            if (!orderCheck) throw new Error("Order not found");

            // Take the return's value back out at the cost it was booked in at, before
            // the reversing rows land and before the line rows are deleted below.
            // Reversing at today's average would leak the drift instead.
            const [oldLines] = await connection.query(
                `SELECT product_id, quantity, avg_cost, unit_cost
				FROM return_order_items WHERE order_id = ?`,
                [order_id],
            );
            await ReturnModel.applyReturnCost(
                connection,
                database_id,
                oldLines,
                -1,
            );

            // add deleted items to inventory transactions, at the return's own datetime
            // and linked to it (Q6: the return never happened)
            // REVERSERETURN cancels a RETURN, so it must carry the opposite sign —
            // see the note on the same statement in editReturn above.
            await connection.query(
                `INSERT INTO inventory_transactions (product_id_fk, database_id, transaction_type, transaction_datetime, quantity, order_id_fk, transaction_notes) SELECT product_id, ?, 'REVERSERETURN', ?, -quantity, ?, ? FROM return_order_items WHERE order_id = ?`,
                [
                    database_id,
                    orderCheck.order_datetime,
                    orderCheck.order_id,
                    orderCheck.invoice_number,
                    order_id,
                ],
            );

            // The refund paid with it (the link rule), found while the return is still
            // there and soft-deleted like any payment, in this transaction: its voucher
            // is locked first, as deletePayment and the Returned Payments edit do.
            if (deleteRefund) {
                const refund = await refundOfReturn(
                    connection,
                    database_id,
                    orderCheck.order_id,
                );
                if (refundId !== null && refund?.journal_id !== refundId) {
                    throw new AppError(
                        "This return's returned payment changed since you were asked. Nothing was deleted: try again.",
                        409,
                    );
                }
                const voucher =
                    refund &&
                    (await Payment.lockPaymentVoucher(
                        connection,
                        database_id,
                        refund.journal_id,
                        [Payment.RETURNED_PAYMENT],
                    ));
                if (voucher) {
                    await Payment.softDeleteVoucher(
                        connection,
                        database_id,
                        voucher.journal_id,
                    );
                }
            }

            //delete voucher and items
            let deleteVoucherQuery = `DELETE FROM journal_vouchers WHERE journal_id = ?`;
            await connection.query(
                deleteVoucherQuery,
                orderCheck.journal_voucher_id,
            );

            let deleteJournalItemsQuery = `DELETE FROM journal_items WHERE journal_id_fk = ?`;
            await connection.query(
                deleteJournalItemsQuery,
                orderCheck.journal_voucher_id,
            );

            // delete old items
            let deleteItemsQuery = `DELETE FROM return_order_items WHERE order_id = ?`;
            await connection.query(deleteItemsQuery, order_id);

            // delete old invoice
            let deleteOrderQuery = `DELETE FROM return_orders WHERE order_id = ?`;
            await connection.query(deleteOrderQuery, order_id);

            await connection.commit();
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }
}

module.exports = ReturnModel;
