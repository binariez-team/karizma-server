const pool = require("../config/database");

class Accounts {
    // A partner's statement: the opening balance, then every line of the range in the
    // order it happened. UNION ALL keeps every line (UNION would merge two identical
    // ones), and lines of the same second follow the voucher, then the line id (date
    // audit D-22), so the running balance is the same on every load.
    static async getAccountDetailsById(
        database_id,
        account_id,
        startDate,
        endDate
    ) {
        let query = `
			WITH partner_balance AS (
				SELECT
					SUM(CASE WHEN ji.debit IS NOT NULL THEN ji.debit ELSE 0 END) AS debit,
					SUM(CASE WHEN ji.credit IS NOT NULL THEN ji.credit ELSE 0 END) AS credit
				FROM
					journal_items ji
				INNER JOIN
					journal_vouchers jv ON ji.journal_id_fk = jv.journal_id
				WHERE
					ji.partner_id_fk = ?
					AND Date(jv.journal_date) < ?
					AND ji.is_deleted = 0
					AND jv.database_id = ?
			)
			SELECT
				NULL AS journal_id,
				NULL AS journal_item_id,
                NULL AS order_id,
				NULL AS journal_date,
				NULL AS journal_number,
				'Initial Balance' AS journal_description,
				COALESCE(pb.debit, 0) AS debit,
				COALESCE(pb.credit, 0) AS credit,
				
				NULL AS account_name,
				COALESCE(pb.debit, 0) - COALESCE(pb.credit, 0) AS balance
			FROM
				partner_balance pb

			UNION ALL
			(
			SELECT
			jv.journal_id,
			ji.journal_item_id,
            COALESCE(SO.order_id, RO.order_id) AS order_id,
			jv.journal_date AS journal_date,
			jv.journal_number,
			jv.journal_description,
			ji.debit,
			ji.credit,
			
			aa.name AS account_name,
			NULL AS balance

			FROM
			journal_items ji
			INNER JOIN
			accounts aa ON ji.partner_id_fk  = aa.account_id
			INNER JOIN
			journal_vouchers jv ON jv.journal_id = ji.journal_id_fk
			
			LEFT JOIN sales_orders SO ON jv.journal_description = 'Invoice' AND  jv.journal_id = SO.journal_voucher_id
			LEFT JOIN return_orders RO ON jv.journal_description = 'Return' AND  jv.journal_id = RO.journal_voucher_id
			WHERE
			ji.partner_id_fk  = ?
			AND DATE(jv.journal_date) BETWEEN ? AND ?
			AND ji.is_deleted = 0
			AND jv.database_id = ?
			)
			ORDER BY
			journal_date ASC, journal_id ASC, journal_item_id ASC`;
        const [rows] = await pool.query(query, [
            account_id,
            startDate,
            database_id,
            account_id,
            startDate,
            endDate,
            database_id,
        ]);
        return rows;
    }

    // get id by account number
    static async getIdByAccountNumber(number) {
        const query = `SELECT id FROM chart_of_accounts WHERE account_number = ?`;
        const [id] = await pool.query(query, number);
        return id;
    }

    //get multi accounts starting with account number
    static async getAccountsByAccountNumber(account_number) {
        const query = `SELECT * FROM chart_of_accounts WHERE account_number LIKE ?`;
        const [rows] = await pool.query(query, account_number);
        return rows;
    }
}
module.exports = Accounts;
