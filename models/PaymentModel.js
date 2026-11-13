const pool = require("../config/database");
const Accounts = require("./AccountsModel");
const {
    parseClientDate,
    resolveEditedDatetime,
} = require("../utils/beirutTime");
const { nextNumber } = require("./NumberSequence");
const {
    REFUND,
    REFUND_LINES,
    LINKED_RETURN,
    ROW_COLUMNS,
} = require("./ReturnRefund");

// What an edit's payment_date leaves alone, read as resolveEditedDatetime reads it:
// nothing sent, the stored datetime to the minute, or (a day without a time) its day.
// A value that names no date throws its DateError (400 naming payment_date).
const keepsDatetime = (value, stored) => {
    if (value === undefined || value === null || value === "") return true;
    const { day, datetime } = parseClientDate(value, "payment_date");
    return datetime
        ? datetime.slice(0, 16) === stored.slice(0, 16)
        : day === stored.slice(0, 10);
};

class Payment {
    // journal_description of the vouchers this model creates and may edit/delete
    static CUSTOMER_PAYMENT = "Payment Received";
    static SUPPLIER_PAYMENT = "Supplier Payment";
    // money paid back to a customer, with a return or on its own (models/ReturnRefund.js)
    static RETURNED_PAYMENT = REFUND;

    // The accounts a customer payment can be received into (as Expense/Transfer). Any
    // other chart account would book Dr <it> / Cr 413: e.g. 108 Partner Drawings, which
    // would count as a share taken with no approval (reports-v2 M32).
    static MONEY_ACCOUNTS = ["531", "532"];

    // The journal_number prefix every creator of each kind stamps: 'Payment Received'
    // is only created as PAY#### (here and SellOrdersModel.addOrder), 'Payment
    // Returned' only as PAY#### (here and ReturnModel.addReturn), 'Supplier Payment'
    // only as REC#### (here and PurchaseModel). Free-text vouchers can carry any
    // description (expenses are EXP####, balance corrections 'Manual Transaction'), so
    // the description alone does not prove a voucher is a payment.
    static NUMBER_PREFIX = {
        [Payment.CUSTOMER_PAYMENT]: "PAY",
        [Payment.RETURNED_PAYMENT]: "PAY",
        [Payment.SUPPLIER_PAYMENT]: "REC",
    };

    // What editReturnedPayment answers: { status } with one of these (and the return's
    // number with FOLLOWS_RETURN)
    static RETURNED_EDIT = Object.freeze({
        OK: "ok",
        NOT_FOUND: "not_found",
        NO_CUSTOMER: "no_customer",
        FOLLOWS_RETURN: "follows_return",
    });

    // Vouchers share one table and one id space with invoices, returns, transfers,
    // initial balances and manual debt corrections, so an id alone must never be
    // enough to rewrite or delete one. Returns the voucher (row-locked for the rest
    // of the transaction) only when it is a live voucher of this tenant with one of
    // the allowed descriptions and that kind's number prefix; undefined for anything
    // else, so a caller cannot tell a missing id from another tenant's or another
    // kind of voucher.
    static async lockPaymentVoucher(
        connection,
        database_id,
        journal_id,
        descriptions,
    ) {
        const [[voucher]] = await connection.query(
            `SELECT journal_id, journal_description, journal_number, journal_date FROM journal_vouchers
            WHERE journal_id = ? AND database_id = ? AND is_deleted = 0
              AND journal_description IN (?)
            FOR UPDATE`,
            [journal_id, database_id, descriptions],
        );
        // Checked here, on the stored values: the IN above cannot pair each description
        // with its own prefix, and it compares through the column's case-, accent- and
        // trailing-space-insensitive collation, while this lookup is exact.
        const prefix =
            voucher && Payment.NUMBER_PREFIX[voucher.journal_description];
        if (!prefix || !String(voucher.journal_number ?? "").startsWith(prefix)) {
            return undefined;
        }
        return voucher;
    }

    // create payment
    // paymentData.payment_date is the stored datetime the controller resolved (date
    // audit Q3/Q4: the dialog's date and time, or now).
    static async addCustomerPayment(database_id, paymentData) {
        // Read before the connection is taken. A pool query made while holding one
        // waits for a second connection: ten saves at once would each hold one and
        // wait forever, and every route of the server with them. (Nor may one follow
        // the PAY number: models/NumberSequence.js.)
        let [moneyAccount] = await Accounts.getIdByAccountNumber(
            paymentData.money_account,
        );
        let [_413] = await Accounts.getIdByAccountNumber("413");

        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            // account_id becomes the voucher's partner and fetchPaymentById echoes
            // that account's name, phone and address back, so it must be one of this
            // tenant's customers — the same set GET /customers offers the dialog.
            const [[customer]] = await connection.query(
                `SELECT account_id, name FROM accounts
                WHERE account_id = ? AND database_id = ? AND is_customer = 1 AND is_deleted = 0`,
                [paymentData.account_id, database_id],
            );
            if (!customer) {
                await connection.rollback();
                return null;
            }

            let payment_number = await nextNumber(connection, "PAY");

            //insert to vouchers and journal_items
            let query = `INSERT INTO journal_vouchers ( database_id, journal_number, journal_date, journal_description, journal_notes, total_value) VALUES (?, ?, ?, ?, ?, ?)`;
            const [journal_voucher] = await connection.query(query, [
                database_id,
                payment_number,
                paymentData.payment_date,
                "Payment Received",
                paymentData.money_account,
                paymentData.amount,
            ]);

            const customer_name = customer.name;

            const firstItem = {
                database_id: database_id,
                journal_id_fk: journal_voucher.insertId,
                journal_date: paymentData.payment_date,
                account_id_fk: moneyAccount.id,
                reference_number: paymentData.reference_number,
                partner_id_fk: null,
                debit: paymentData.amount,
                credit: 0,
                notes: customer_name,
            };

            await connection.query(
                `INSERT INTO journal_items SET ?`,
                firstItem,
            );

            const secondItem = {
                database_id: database_id,
                journal_id_fk: journal_voucher.insertId,
                journal_date: paymentData.payment_date,
                account_id_fk: _413.id,
                reference_number: paymentData.reference_number,
                partner_id_fk: customer.account_id,
                debit: 0,
                credit: paymentData.amount,
            };
            await connection.query(
                `INSERT INTO journal_items SET ?`,
                secondItem,
            );

            await connection.commit();
            return journal_voucher.insertId;
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    // edit payment
    // Returns false (nothing written) when journal_id is not one of this tenant's
    // live customer payments. The voucher and both lines get one date (date audit D-04,
    // Q5): the stored one while the dialog's date and time are left alone, else the
    // edited one; `now` is the request's stamp. A refused date throws a DateError.
    static async editCustomerPayment(database_id, paymentData, now) {
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            const voucher = await Payment.lockPaymentVoucher(
                connection,
                database_id,
                paymentData.journal_id,
                [Payment.CUSTOMER_PAYMENT],
            );
            if (!voucher) {
                await connection.rollback();
                return false;
            }
            const { journal_id } = voucher;

            paymentData.payment_date = resolveEditedDatetime(
                paymentData.payment_date,
                voucher.journal_date,
                { field: "payment_date", withTime: true, now },
            );

            //insert to vouchers and journal_items
            let query = `UPDATE journal_vouchers SET journal_date = ?, total_value = ?, journal_notes = ? WHERE journal_id = ? and database_id = ?`;
            await connection.query(query, [
                paymentData.payment_date,
                paymentData.amount,
                paymentData.money_account,
                journal_id,
                database_id,
            ]);

            const [moneyAccount] = await Accounts.getIdByAccountNumber(
                paymentData.money_account,
            );

            const [_413] = await Accounts.getIdByAccountNumber("413");

            // Items are reached through their voucher's tenant, not by journal_id_fk
            // alone (journal_items.database_id is nullable, so it is not relied on).
            await connection.query(
                `UPDATE journal_items ji
                INNER JOIN journal_vouchers jv ON jv.journal_id = ji.journal_id_fk
                SET ji.debit = ?, ji.journal_date = ?, ji.account_id_fk = ?
                WHERE ji.journal_id_fk = ? AND jv.database_id = ? AND ji.account_id_fk != ?`,
                [
                    paymentData.amount,
                    paymentData.payment_date,
                    moneyAccount.id,
                    journal_id,
                    database_id,
                    _413.id,
                ],
            );

            await connection.query(
                `UPDATE journal_items ji
                INNER JOIN journal_vouchers jv ON jv.journal_id = ji.journal_id_fk
                SET ji.credit = ?, ji.journal_date = ?
                WHERE ji.journal_id_fk = ? AND jv.database_id = ? AND ji.account_id_fk = ?`,
                [
                    paymentData.amount,
                    paymentData.payment_date,
                    journal_id,
                    database_id,
                    _413.id,
                ],
            );

            await connection.commit();
            return true;
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    // Soft-deletes a payment voucher and its items. `descriptions` is the set of
    // payment kinds the caller may delete (the controller decides by role); returns
    // false (nothing written) for any other voucher.
    static async deletePayment(database_id, journal_id, descriptions) {
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            const voucher = await Payment.lockPaymentVoucher(
                connection,
                database_id,
                journal_id,
                descriptions,
            );
            if (!voucher) {
                await connection.rollback();
                return false;
            }

            await Payment.softDeleteVoucher(
                connection,
                database_id,
                voucher.journal_id,
            );

            await connection.commit();
            return true;
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    // The soft delete itself, in the caller's transaction, on a voucher it has locked
    // (lockPaymentVoucher): deletePayment, and ReturnModel.deleteReturn for the refund
    // of a return deleted with it.
    static async softDeleteVoucher(connection, database_id, journal_id) {
        // journal_id_fk has no index, so a locking UPDATE filtered on it would scan
        // and lock every journal_items row until commit (blocking all tenants'
        // inserts). Read the ids first (non-locking) and update by primary key.
        const [items] = await connection.query(
            `SELECT ji.journal_item_id FROM journal_items ji
            INNER JOIN journal_vouchers jv ON jv.journal_id = ji.journal_id_fk
            WHERE ji.journal_id_fk = ? AND jv.database_id = ?`,
            [journal_id, database_id],
        );
        if (items.length) {
            await connection.query(
                `UPDATE journal_items ji
                INNER JOIN journal_vouchers jv ON jv.journal_id = ji.journal_id_fk
                SET ji.is_deleted = 1
                WHERE ji.journal_item_id IN (?) AND ji.journal_id_fk = ? AND jv.database_id = ?`,
                [
                    items.map((item) => item.journal_item_id),
                    journal_id,
                    database_id,
                ],
            );
        }

        await connection.query(
            `UPDATE journal_vouchers SET is_deleted = 1 WHERE journal_id = ? AND database_id = ?`,
            [journal_id, database_id],
        );
    }

    // fetch payment by ID
    static async fetchPaymentById(database_id, id) {
        const query = `SELECT
				A.name AS customer_name,
				A.phone AS customer_phone,
				A.address AS customer_address,
				A.account_id AS account_id,
				A.account_id AS customer_id,
                A.account_id AS partner_id,
				JV.*,
                JV.total_value as amount,
				JV.journal_date AS payment_date,
                JV.journal_notes AS money_account
                FROM journal_vouchers JV
                INNER JOIN journal_items I ON JV.journal_id = I.journal_id_fk
                INNER JOIN accounts A ON I.partner_id_fk = A.account_id
                WHERE JV.is_deleted = 0 AND JV.journal_id = ? AND JV.database_id = ?`;

        const [[result]] = await pool.query(query, [id, database_id]);
        return result;
    }

    // ##############################################################################################
    // ####################### returned payments (2026-11-12) #######################################
    // Money paid back to a customer (models/ReturnRefund.js): a customer payment the other
    // way round, Cr 531 | 532 (notes = the customer's name) / Dr 413 (partner = the
    // customer), under 'Payment Returned' and the same PAY numbers. Like customer
    // payments: any login of the tenant, no audit, no socket event.

    // Register one on its own (POST /payment/returned, the Return Payment dialog).
    // paymentData.payment_date is the stored datetime the controller resolved (Q3/Q4).
    // reference_number '' marks it standalone: it names no return, and is never NULL
    // so the pre-2026-10-26 link can never adopt it. Returns the voucher id, or null
    // when account_id is not one of this tenant's live customers.
    static async addReturnedPayment(database_id, paymentData) {
        // Read before the connection is taken (addCustomerPayment): never a pool query
        // while holding one, and none once the PAY number is taken (NumberSequence.js)
        const [moneyAccount] = await Accounts.getIdByAccountNumber(
            paymentData.money_account,
        );
        const [_413] = await Accounts.getIdByAccountNumber("413");

        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            // the partner, and the name on the money line (Cash history shows it)
            const [[customer]] = await connection.query(
                `SELECT account_id, name FROM accounts
                WHERE account_id = ? AND database_id = ? AND is_customer = 1 AND is_deleted = 0`,
                [paymentData.account_id, database_id],
            );
            if (!customer) {
                await connection.rollback();
                return null;
            }

            const payment_number = await nextNumber(connection, "PAY");

            const [journal_voucher] = await connection.query(
                `INSERT INTO journal_vouchers (database_id, journal_number, journal_date, journal_description, journal_notes, reference_number, total_value) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [
                    database_id,
                    payment_number,
                    paymentData.payment_date,
                    Payment.RETURNED_PAYMENT,
                    paymentData.money_account,
                    "",
                    paymentData.amount,
                ],
            );

            // the money goes out of the till (or Whish)...
            await connection.query(`INSERT INTO journal_items SET ?`, {
                database_id: database_id,
                journal_id_fk: journal_voucher.insertId,
                journal_date: paymentData.payment_date,
                account_id_fk: moneyAccount.id,
                partner_id_fk: null,
                debit: 0,
                credit: paymentData.amount,
                notes: customer.name,
            });

            // ...and the customer owes it back: their balance rises by the amount
            await connection.query(`INSERT INTO journal_items SET ?`, {
                database_id: database_id,
                journal_id_fk: journal_voucher.insertId,
                journal_date: paymentData.payment_date,
                account_id_fk: _413.id,
                partner_id_fk: customer.account_id,
                debit: paymentData.amount,
                credit: 0,
            });

            await connection.commit();
            return journal_voucher.insertId;
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    // Edit one (PUT /payment/returned); `now` is the request's stamp. Returns
    // { status } (RETURNED_EDIT). A refund that follows a live return keeps the
    // return's date and customer, which a return edit moves: only its amount and
    // Cash/Whish change here, and another date or customer is refused (FOLLOWS_RETURN,
    // with the return's number). Once its return is gone, or for a standalone one, the
    // date changes too (Q5: the window, and one of an older month keeps its date) and
    // so does the customer (one of this tenant's live customers; its 413 partner and the
    // name on the money line move). Its reference is kept. The voucher and both lines
    // take one date (D-04). A refused date throws a DateError.
    static async editReturnedPayment(database_id, paymentData, now) {
        // Read before the row lock is taken, so it is never held across a pool wait
        const [moneyAccount] = await Accounts.getIdByAccountNumber(
            paymentData.money_account,
        );
        const [_413] = await Accounts.getIdByAccountNumber("413");

        const { OK, NOT_FOUND, NO_CUSTOMER, FOLLOWS_RETURN } =
            Payment.RETURNED_EDIT;
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            const voucher = await Payment.lockPaymentVoucher(
                connection,
                database_id,
                paymentData.journal_id,
                [Payment.RETURNED_PAYMENT],
            );
            // its customer and whether it follows a return, read under that lock
            const stored =
                voucher &&
                (await Payment.fetchReturnedPaymentById(
                    database_id,
                    voucher.journal_id,
                    connection,
                ));
            if (!stored) {
                await connection.rollback();
                return { status: NOT_FOUND };
            }
            const { journal_id } = voucher;

            // undefined: left out, so it stays with its customer
            const account_id = paymentData.account_id;
            const movesCustomer =
                account_id !== undefined && account_id !== stored.customer_id;

            let payment_date = voucher.journal_date;
            let customer = {
                account_id: stored.customer_id,
                name: stored.customer_name,
            };
            if (stored.link_state === "linked") {
                if (
                    movesCustomer ||
                    !keepsDatetime(paymentData.payment_date, voucher.journal_date)
                ) {
                    await connection.rollback();
                    return {
                        status: FOLLOWS_RETURN,
                        return_number: stored.return_number,
                    };
                }
            } else {
                payment_date = resolveEditedDatetime(
                    paymentData.payment_date,
                    voucher.journal_date,
                    { field: "payment_date", withTime: true, now },
                );
                if (movesCustomer) {
                    const [[moved]] = account_id
                        ? await connection.query(
                              `SELECT account_id, name FROM accounts
                              WHERE account_id = ? AND database_id = ? AND is_customer = 1 AND is_deleted = 0`,
                              [account_id, database_id],
                          )
                        : [[]];
                    if (!moved) {
                        await connection.rollback();
                        return { status: NO_CUSTOMER };
                    }
                    customer = moved;
                }
            }

            await connection.query(
                `UPDATE journal_vouchers SET journal_date = ?, total_value = ?, journal_notes = ? WHERE journal_id = ? AND database_id = ?`,
                [
                    payment_date,
                    paymentData.amount,
                    paymentData.money_account,
                    journal_id,
                    database_id,
                ],
            );

            // The sides of editCustomerPayment reversed. Items are reached through
            // their voucher's tenant, not by journal_id_fk alone (journal_items.
            // database_id is nullable, so it is not relied on), and are read first
            // (non-locking: the voucher's lock keeps them as they are) and updated
            // by primary key, as softDeleteVoucher does: journal_id_fk may have no
            // index, and a locking UPDATE filtered on it would lock every line of
            // every tenant until commit. The money line may switch 531 <-> 532.
            const [items] = await connection.query(
                `SELECT ji.journal_item_id, ji.account_id_fk FROM journal_items ji
                INNER JOIN journal_vouchers jv ON jv.journal_id = ji.journal_id_fk
                WHERE ji.journal_id_fk = ? AND jv.database_id = ?`,
                [journal_id, database_id],
            );
            const idsOf = (lines) => lines.map((line) => line.journal_item_id);
            const onCustomer = (line) => line.account_id_fk === _413.id;
            const moneyLines = idsOf(items.filter((line) => !onCustomer(line)));
            const partnerLines = idsOf(items.filter(onCustomer));

            if (moneyLines.length) {
                await connection.query(
                    `UPDATE journal_items
                    SET credit = ?, debit = 0, journal_date = ?, account_id_fk = ?,
                        notes = ?
                    WHERE journal_item_id IN (?) AND journal_id_fk = ?`,
                    [
                        paymentData.amount,
                        payment_date,
                        moneyAccount.id,
                        customer.name,
                        moneyLines,
                        journal_id,
                    ],
                );
            }

            if (partnerLines.length) {
                await connection.query(
                    `UPDATE journal_items
                    SET debit = ?, credit = 0, journal_date = ?, partner_id_fk = ?
                    WHERE journal_item_id IN (?) AND journal_id_fk = ?`,
                    [
                        paymentData.amount,
                        payment_date,
                        customer.account_id,
                        partnerLines,
                        journal_id,
                    ],
                );
            }

            await connection.commit();
            return { status: OK };
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    // One returned payment as the page reads it (ReturnRefund ROW_COLUMNS), or
    // undefined: the answer of POST / PUT /payment/returned. `db`: the pool, or a
    // transaction's connection.
    static async fetchReturnedPaymentById(database_id, journal_id, db = pool) {
        const [[row]] = await db.query(
            `SELECT ${ROW_COLUMNS}
            FROM journal_vouchers P
            ${REFUND_LINES}
            ${LINKED_RETURN}
            WHERE P.journal_id = ? AND P.database_id = ? AND P.is_deleted = 0
              AND P.journal_description = ?`,
            [journal_id, database_id, Payment.RETURNED_PAYMENT],
        );
        return row;
    }

    // Returns false (nothing written) when account_id is not a live supplier.
    // paymentData.payment_date is the stored datetime the controller resolved.
    static async addSupplierPayment(database_id, paymentData) {
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            // Suppliers are not per-tenant (the /suppliers list ignores database_id),
            // so ownership cannot be checked; but the partner must at least be a live
            // supplier, not e.g. some tenant's customer whose balance this would move.
            const [[supplier]] = await connection.query(
                `SELECT account_id FROM accounts
                WHERE account_id = ? AND is_supplier = 1 AND is_deleted = 0`,
                [paymentData.account_id],
            );
            if (!supplier) {
                await connection.rollback();
                return false;
            }

            // Read before the number is taken: from then on this transaction holds the
            // REC sequence row until it ends (models/NumberSequence.js)
            let [_531] = await Accounts.getIdByAccountNumber("531");
            let [_401] = await Accounts.getIdByAccountNumber("401");

            let payment_number = await nextNumber(connection, "REC");

            //insert to vouchers and journal_items
            let query = `INSERT INTO journal_vouchers (database_id, journal_number, journal_date, journal_description, total_value) VALUES (?, ?, ?, ?, ?)`;
            const [journal_voucher] = await connection.query(query, [
                database_id,
                payment_number,
                paymentData.payment_date,
                "Supplier Payment",
                paymentData.amount,
            ]);

            const firstItem = {
                journal_id_fk: journal_voucher.insertId,
                journal_date: paymentData.payment_date,
                account_id_fk: _531.id,
                reference_number: paymentData.reference_number,
                debit: 0,
                credit: paymentData.amount,
                database_id: database_id,
            };

            await connection.query(
                `INSERT INTO journal_items SET ?`,
                firstItem,
            );

            const secondItem = {
                journal_id_fk: journal_voucher.insertId,
                journal_date: paymentData.payment_date,
                account_id_fk: _401.id,
                reference_number: paymentData.reference_number,
                partner_id_fk: supplier.account_id,
                debit: paymentData.amount,
                credit: 0,
                database_id: database_id,
            };
            await connection.query(
                `INSERT INTO journal_items SET ?`,
                secondItem,
            );

            await connection.commit();
            return true;
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    // edit payment
    // Returns false (nothing written) when journal_id is not one of this tenant's
    // live supplier payments. One date for the voucher and both lines, as for customer
    // payments (D-04, Q5).
    static async editSupplierPayment(database_id, paymentData, now) {
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            const voucher = await Payment.lockPaymentVoucher(
                connection,
                database_id,
                paymentData.journal_id,
                [Payment.SUPPLIER_PAYMENT],
            );
            if (!voucher) {
                await connection.rollback();
                return false;
            }
            const { journal_id } = voucher;

            paymentData.payment_date = resolveEditedDatetime(
                paymentData.payment_date,
                voucher.journal_date,
                { field: "payment_date", withTime: true, now },
            );

            //insert to vouchers and journal_items
            let query = `UPDATE journal_vouchers SET journal_date = ?, total_value = ? WHERE journal_id = ? AND database_id = ?`;
            const [journal_voucher] = await connection.query(query, [
                paymentData.payment_date,
                paymentData.amount,
                journal_id,
                database_id,
            ]);

            let [_531] = await Accounts.getIdByAccountNumber("531");

            // Items are reached through their voucher's tenant, not by journal_id_fk
            // alone (journal_items.database_id is nullable, so it is not relied on).
            await connection.query(
                `UPDATE journal_items ji
                INNER JOIN journal_vouchers jv ON jv.journal_id = ji.journal_id_fk
                SET ji.credit = ?, ji.journal_date = ?
                WHERE ji.journal_id_fk = ? AND jv.database_id = ? AND ji.account_id_fk = ?`,
                [
                    paymentData.amount,
                    paymentData.payment_date,
                    journal_id,
                    database_id,
                    _531.id,
                ],
            );

            let [_401] = await Accounts.getIdByAccountNumber("401");

            await connection.query(
                `UPDATE journal_items ji
                INNER JOIN journal_vouchers jv ON jv.journal_id = ji.journal_id_fk
                SET ji.debit = ?, ji.journal_date = ?
                WHERE ji.journal_id_fk = ? AND jv.database_id = ? AND ji.account_id_fk = ?`,
                [
                    paymentData.amount,
                    paymentData.payment_date,
                    journal_id,
                    database_id,
                    _401.id,
                ],
            );

            await connection.commit();
            return true;
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }
}
module.exports = Payment;
