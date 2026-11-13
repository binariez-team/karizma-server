// ##############################################################################################
// ####################### returned payments and their returns (2026-11-12) ####################
// A returned payment ("refund") is money paid back to a customer: a 'Payment Returned'
// voucher numbered from the payments' PAY sequence, Cr 531 Cash or 532 Whish (no partner;
// notes = the customer's name) / Dr 413 (partner = the customer), so it raises the
// customer's balance by its amount. journal_notes holds the money account ('531' | '532'),
// but refunds written before 2026-11-12 have NULL there: readers take the money account
// from the money line's chart account instead. Two writers:
// - ReturnModel.addReturn, paid with a return (Cash only): reference_number = the
//   return's RET#### (NULL on refunds written before 2026-10-26);
// - PaymentModel.addReturnedPayment, on its own (the Return Payment dialog):
//   reference_number '' (never NULL, so the legacy match below can never adopt it).
//
// LINK RULE, written only here: a live refund follows a live return of the same database
// when its partner (413) line is the return's customer, its date is the return's datetime
// to the second, and its reference names the return — or, written before 2026-10-26, is
// NULL. RET numbers are MAX()+1 over return_orders and a deleted return's number is handed
// out again, so the number alone would adopt the refund a deleted return left behind: the
// customer and the time must match too. When several refunds match one return, the newest
// (highest journal_id) is its refund: an older one was left behind by a deleted return
// whose number the new one reuses, for the same customer at the same second (a past-day
// return is always stamped 12:00:00), and stays 'return_deleted' — the return's own
// refund is always written after it. (A new return with no refund of its own still takes
// such a refund over: the data cannot tell them apart.)
//
// return_orders.invoice_number (utf8mb3_general_ci) cannot be compared with
// journal_vouchers.reference_number (utf8mb3_unicode_ci) as they are
// (ER_CANT_AGGREGATE_2COLLATIONS), so both are read as utf8mb4 (same collation on both
// sides, case-insensitive as before). Not COLLATE utf8mb3_unicode_ci: MySQL only knows
// that name from 8.0.30 (utf8_unicode_ci before), and every return edit runs this rule.
//
// A linked refund follows its return: a return edit moves its date and customer, and a
// return delete asks whether it goes too (DELETE /return/:order_id?refund=delete|keep).
// On the Returned Payments page only its amount and Cash/Whish change. Once its return is
// gone (link_state 'return_deleted'), or for a standalone one, everything does.

const REFUND = "Payment Returned";

// The rule, over the refund voucher `P` and its partner line `I`, against the return `R`
const linkedTo = (R, P = "P", I = "I") => `${P}.journal_description = '${REFUND}' AND ${P}.is_deleted = 0
        AND ${R}.database_id = ${P}.database_id AND ${R}.is_deleted = 0
        AND ${R}.customer_id = ${I}.partner_id_fk AND ${R}.order_datetime = ${P}.journal_date
        AND (${P}.reference_number IS NULL
            OR CONVERT(${P}.reference_number USING utf8mb4)
                = CONVERT(${R}.invoice_number USING utf8mb4))`;

// ...and no refund newer than P matches the return `R` as well: of several, the newest is
// its refund (above). Over P; its own aliases P2 / I2.
const noNewerRefund = (R) => `NOT EXISTS (SELECT 1 FROM journal_vouchers P2
            INNER JOIN journal_items I2 ON I2.journal_id_fk = P2.journal_id
                AND I2.partner_id_fk IS NOT NULL AND I2.is_deleted = 0
            WHERE P2.journal_id > P.journal_id AND ${linkedTo(R, "P2", "I2")})`;

// A refund's two lines, over its voucher P: I its partner (413) line and A the customer,
// M its money line (531 | 532) and CM that line's chart account. Exactly one row per refund.
const REFUND_LINES = `INNER JOIN journal_items I ON I.journal_id_fk = P.journal_id
            AND I.partner_id_fk IS NOT NULL AND I.is_deleted = 0
        INNER JOIN accounts A ON A.account_id = I.partner_id_fk
        INNER JOIN journal_items M ON M.journal_id_fk = P.journal_id
            AND M.partner_id_fk IS NULL AND M.is_deleted = 0
        INNER JOIN chart_of_accounts CM ON CM.id = M.account_id_fk`;

// The live return a refund follows, as RO (all NULL when none): the lowest order_id the
// rule matches, of the returns it is the newest matching refund of. After REFUND_LINES.
const LINKED_RETURN = `LEFT JOIN return_orders RO ON RO.order_id = (
            SELECT MIN(L.order_id) FROM return_orders L
            WHERE ${linkedTo("L")} AND ${noNewerRefund("L")})`;

// One returned payment as the Returned Payments page and its dialog read it (the history
// search, and the answer of POST / PUT /payment/returned), over REFUND_LINES and
// LINKED_RETURN. return_number: the return it follows (also for a pre-2026-10-26 refund,
// whose reference is NULL), else the RET number it names, else null. link_state:
// 'linked' | 'return_deleted' (it names a return, or is from before 2026-10-26, and no live
// return matches) | 'standalone' (made on its own).
const ROW_COLUMNS = `P.journal_id,
        P.journal_number,
        P.journal_date AS payment_date,
        P.total_value AS amount,
        CM.account_number AS money_account,
        A.account_id AS customer_id,
        A.name AS customer_name,
        A.phone AS customer_phone,
        A.address AS customer_address,
        CASE WHEN RO.order_id IS NOT NULL THEN CONVERT(RO.invoice_number USING utf8mb4)
            WHEN P.reference_number LIKE 'RET%'
                THEN CONVERT(P.reference_number USING utf8mb4) END AS return_number,
        RO.order_id AS return_order_id,
        CASE WHEN RO.order_id IS NOT NULL THEN 'linked'
            WHEN P.reference_number = '' THEN 'standalone'
            ELSE 'return_deleted' END AS link_state`;

// The refund paid with return `order_id` of this database by the rule (the newest that
// matches), or null: { journal_id, journal_number, amount, money_account,
// payment_date }. Read on `db`: the pool, or the caller's transaction (a return edit or
// delete, before its stored row is rewritten). A plain read, as before: a locking one
// would also lock every voucher it scans; the writes that follow lock just the refund.
const refundOfReturn = async (db, database_id, order_id) => {
    const [[refund]] = await db.query(
        `SELECT P.journal_id, P.journal_number, P.total_value AS amount,
            CM.account_number AS money_account, P.journal_date AS payment_date
        FROM return_orders R
        INNER JOIN journal_vouchers P ON P.database_id = R.database_id
            AND P.journal_date = R.order_datetime
        ${REFUND_LINES}
        WHERE R.order_id = ? AND R.database_id = ? AND ${linkedTo("R")}
        ORDER BY P.journal_id DESC
        LIMIT 1`,
        [order_id, database_id],
    );
    return refund ?? null;
};

module.exports = {
    REFUND,
    linkedTo,
    noNewerRefund,
    REFUND_LINES,
    LINKED_RETURN,
    ROW_COLUMNS,
    refundOfReturn,
};
