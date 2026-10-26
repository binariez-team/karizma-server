const pool = require("../config/database");
const { invoiceContains } = require("./UserHistoryModel");
const { ACTOR_COLUMNS, actorJoins } = require("./OrderActors");
const { searchDay, dayRange, pageOf, pageResult } = require("./HistorySearch");

class AdminHistory {
    // fetch deliver invoices for admin. Capped: the newest `limit` rows from `offset`,
    // or { rows, total, limit, offset } when the screen sends paged: true (D-13,
    // HistorySearch); order_id ends the order so a page never repeats a row.
    static async fetchDeliverHistory(criteria, database_id) {
        console.log(criteria);
        const page = pageOf(criteria);
        let from = `FROM deliver_orders O
				INNER JOIN user_database U ON O.database_id = U.database_id
				${actorJoins("O")}
				WHERE O.is_deleted = 0 AND O.admin_id_fk = ?`;
        const params = [database_id];
        // \ % _ match literally: the same partial match as the user deliver lists
        if (criteria.invoice_number) {
            from += ` AND O.invoice_number LIKE ?`;
            params.push(invoiceContains(criteria.invoice_number));
        }
        // user_id is the recipient's database_id (the client offers the
        // GET /deliver/users list), not users.user_id
        if (criteria.user_id) {
            from += ` AND O.database_id = ?`;
            params.push(criteria.user_id);
        }
        // From / To, both inclusive Beirut days (HistorySearch)
        from += dayRange(
            "O.order_datetime",
            searchDay(criteria.start_date, "start_date"),
            searchDay(criteria.end_date, "end_date"),
            params,
        );

        // headers only: lines are fetched per invoice via GET /admin-history/deliver/:order_id/items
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
        return pageResult(page, rows, async () => {
            const [[{ total }]] = await pool.query(
                `SELECT COUNT(*) AS total ${from}`,
                params,
            );
            return total;
        });
    }

    // fetch moneyTransfer for admin
    static async fetchMoneyTransferHistory(database_id, criteria) {
        let sql = `SELECT
        	U.first_name AS first_name,
			U.last_name AS last_name,
        	jv.*,
        	DATE(jv.journal_date) AS order_date
			FROM journal_vouchers jv
			INNER JOIN users U ON U.database_id = jv.database_id AND U.user_type != 'staff'
			WHERE jv.database_id = ? AND jv.journal_description ="Transfer"
			AND jv.is_deleted = 0 `;
        const params = [database_id];
        if (criteria.invoice_number) {
            sql += ` AND jv.journal_number = ?`;
            params.push(criteria.invoice_number);
        }
        if (criteria.database_id) {
            sql += ` AND jv.database_id = ?`;
            params.push(criteria.database_id);
        }
        // one Beirut day (HistorySearch)
        const day = searchDay(criteria.order_date, "order_date");
        sql += dayRange("jv.journal_date", day, day, params);

        sql += ` ORDER BY order_date DESC, jv.journal_number DESC`;

        const [rows] = await pool.query(sql, params);
        return rows;
    }

    //fetch purchase history. Capped and paged like fetchDeliverHistory.
    static async fetchPurchaseHistory(criteria) {
        const page = pageOf(criteria);
        let from = `FROM purchase_orders PO
            LEFT JOIN accounts  A ON PO.partner_id_fk  = A.account_id
            WHERE PO.is_deleted = 0`;
        const params = [];
        if (criteria.invoice_number) {
            from += ` AND PO.invoice_number LIKE ?`;
            params.push(`%${criteria.invoice_number}%`);
        }
        if (criteria.supplier_id) {
            from += ` AND PO.partner_id_fk = ?`;
            params.push(criteria.supplier_id);
        }
        from += dayRange(
            "PO.order_datetime",
            searchDay(criteria.start_date, "start_date"),
            searchDay(criteria.end_date, "end_date"),
            params,
        );

        // headers only: lines are fetched per invoice via fetchPurchaseItems
        const sql = `SELECT
            A.name AS supplier_name,
            A.phone AS supplier_phone,
            A.address AS supplier_address,
            PO.*,
            DATE(PO.order_datetime) AS order_date
            ${from}
        ORDER BY order_date DESC, PO.invoice_number DESC, PO.order_id DESC
        LIMIT ? OFFSET ?`;

        const [rows] = await pool.query(sql, [
            ...params,
            page.limit,
            page.offset,
        ]);
        return pageResult(page, rows, async () => {
            const [[{ total }]] = await pool.query(
                `SELECT COUNT(*) AS total ${from}`,
                params,
            );
            return total;
        });
    }

    // one purchase's lines, same keys the list used to embed. No database_id
    // filter: purchase_orders.database_id is NULL on every row, so this is scoped
    // like the list (admin-only route, not deleted). null when not found / deleted.
    static async fetchPurchaseItems(order_id) {
        const sql = `SELECT
                (SELECT JSON_ARRAYAGG(JSON_OBJECT('order_item_id', M.order_item_id, 'product_id', M.product_id_fk, 'product_name', S.product_name, 'quantity', M.quantity, 'unit_cost', M.unit_cost_usd, 'unit_price', M.unit_cost_usd ))
                    FROM purchase_order_items M
                    INNER JOIN products S ON S.product_id = M.product_id_fk
                    WHERE M.order_id_fk = PO.order_id) items
            FROM purchase_orders PO
            WHERE PO.order_id = ? AND PO.is_deleted = 0`;
        const [rows] = await pool.query(sql, [order_id]);
        if (!rows.length) return null;
        return rows[0].items || [];
    }

    //fetch suppliers payment history. Capped and paged like fetchDeliverHistory (it
    // took a limit but no offset, so nothing past the newest 100 could be reached).
    static async fetchSuppliersPaymentHistory(database_id, criteria) {
        const page = pageOf(criteria);
        let from = `FROM journal_vouchers P
					INNER JOIN journal_items I ON P.journal_id = I.journal_id_fk
					INNER JOIN accounts A ON I.partner_id_fk = A.account_id
					WHERE P.is_deleted = 0 AND P.database_id = ? AND journal_description = 'Supplier Payment'`;
        const params = [database_id];
        if (criteria.payment_number) {
            from += ` AND P.journal_number LIKE ?`;
            params.push(`%${criteria.payment_number}%`);
        }
        if (criteria.partner_id) {
            from += ` AND I.partner_id_fk = ?`;
            params.push(criteria.partner_id);
        }
        from += dayRange(
            "P.journal_date",
            searchDay(criteria.start_date, "start_date"),
            searchDay(criteria.end_date, "end_date"),
            params,
        );

        const sql = `SELECT
						A.name AS partner_name,
						A.phone AS partner_phone,
						A.address AS partner_address,
						A.account_id AS partner_id,
						P.*,
						DATE(P.journal_date) AS payment_date
					${from}
		ORDER BY payment_date DESC, P.journal_number DESC, P.journal_id DESC, I.journal_item_id DESC
				LIMIT ? OFFSET ?`;

        const [rows] = await pool.query(sql, [
            ...params,
            page.limit,
            page.offset,
        ]);
        return pageResult(page, rows, async () => {
            const [[{ total }]] = await pool.query(
                `SELECT COUNT(*) AS total ${from}`,
                params,
            );
            return total;
        });
    }
}

module.exports = AdminHistory;
