const pool = require("../config/database");
const { AppError } = require("../middleware/errorHandler");
const { nowBeirut, resolveNewDatetime } = require("../utils/beirutTime");

// A count or an amount of the dispose header, as the stock page's dialog sends it: a
// finite number or a plain decimal string. Anything else is refused before it is bound
// (an object bound to `?` would expand into `key` = value SQL).
function toHeaderNumber(value, field) {
    const valid =
        typeof value === "number"
            ? Number.isFinite(value)
            : typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value);
    if (!valid) throw new AppError(`Invalid ${field}`, 400);
    return value;
}

class UserProduct {
    static async getAll(database_id) {
        const query = `SELECT
					C.category_name,
					B.brand_name,
					P.product_id,
					P.product_name,
					P.sku,
					P.category_id_fk,
					P.brand_id_fk,
                    I.unit_cost_usd,
                    I.avg_cost_usd,
					I.grandwhole_price_usd,
					I.whole_price_usd,
					I.unit_price_usd,
					I.low_stock_threshold,
					I.show_on_sell_page,
					COALESCE(t.quantity, 0) AS quantity
				FROM products P
				INNER JOIN inventory I ON P.product_id = I.product_id_fk AND I.database_id = ?
				LEFT JOIN products_categories C ON P.category_id_fk = C.category_id
				LEFT JOIN products_brands B ON P.brand_id_fk = B.brand_id
				LEFT JOIN (
					SELECT
						product_id_fk,
						SUM(CASE WHEN transaction_type = 'ADD' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'REMOVE' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'DELETE' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'SUPPLY' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'RETURN' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'SALE' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'DISPOSE' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'DELIVER' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'REVERSERETURN' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'REVERSEDISPOSE' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'REVERSEDELIVER' THEN quantity ELSE 0 END) AS quantity
					FROM inventory_transactions
					WHERE database_id = ?
                    AND is_deleted = 0
					GROUP BY product_id_fk
				) t ON P.product_id = t.product_id_fk
				WHERE P.is_deleted = 0
				ORDER BY P.product_id ASC;`;

        const [result] = await pool.query(query, [database_id, database_id]);
        return result;
    }

    static async getById(database_id, product_id) {
        const query = `SELECT
					C.category_name,
					B.brand_name,
					P.product_id,
					P.product_name,
					P.sku,
					P.category_id_fk,
					P.brand_id_fk,
					I.unit_cost_usd,
                    I.avg_cost_usd,
					I.grandwhole_price_usd,
					I.whole_price_usd,
					I.unit_price_usd,
					I.low_stock_threshold,
					I.show_on_sell_page,
					COALESCE(t.quantity, 0) AS quantity
				FROM products P
				INNER JOIN inventory I ON P.product_id = I.product_id_fk AND I.database_id = ?
				LEFT JOIN products_categories C ON P.category_id_fk = C.category_id
				LEFT JOIN products_brands B ON P.brand_id_fk = B.brand_id
				LEFT JOIN (
					SELECT
						product_id_fk,
						SUM(CASE WHEN transaction_type = 'ADD' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'REMOVE' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'DELETE' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'SUPPLY' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'RETURN' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'SALE' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'DISPOSE' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'DELIVER' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'REVERSERETURN' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'REVERSEDISPOSE' THEN quantity ELSE 0 END) +
						SUM(CASE WHEN transaction_type = 'REVERSEDELIVER' THEN quantity ELSE 0 END) AS quantity
					FROM inventory_transactions
					WHERE database_id = ?
                    AND is_deleted = 0
					GROUP BY product_id_fk
				) t ON P.product_id = t.product_id_fk
				WHERE P.product_id = ?`;

        const [result] = await pool.query(query, [
            database_id,
            database_id,
            product_id,
        ]);
        return result;
    }

    // update
    static async update(database_id, product_id, prices) {
        const query = `UPDATE inventory
            SET grandwhole_price_usd = ?,
            whole_price_usd = ?,
            unit_price_usd = ?,
            low_stock_threshold = ?,
            show_on_sell_page = ?
            WHERE product_id_fk = ? AND database_id = ?;`;

        await pool.query(query, [
            prices.grandwhole_price_usd,
            prices.whole_price_usd,
            prices.unit_price_usd,
            prices.low_stock_threshold ?? null,
            prices.show_on_sell_page ? 1 : 0,
            product_id,
            database_id,
        ]);
    }

    // bulk update sell-page visibility for the current database_id
    static async updateVisibility(database_id, productIds, show) {
        if (!productIds || !productIds.length) return;
        await pool.query(
            `UPDATE inventory SET show_on_sell_page = ? WHERE product_id_fk IN (?) AND database_id = ?`,
            [show ? 1 : 0, productIds, database_id],
        );
    }

    // dispose (the stock page's dialog). Editing or deleting a disposal goes through
    // /dispose/:id (Dispose.model.js); this route's old edit and delete were retired
    // (date audit D-24): the edit wrote an unlinked REVERSEDISPOSE row at MySQL's clock
    // and the delete left it behind, inflating stock.
    static async dispose(database_id, info, products) {
        const connection = await pool.getConnection();

        try {
            await connection.beginTransaction();

            // The dialog's date-only picker (utils/beirutTime.js): today, or no date, is
            // now; a past day is 12:00:00 that day; never in the future (disposals have
            // no back-dating window). It used to be the picked day at the current time.
            const dispose_datetime = resolveNewDatetime(info.dispose_datetime, {
                field: "dispose_datetime",
                now: nowBeirut(),
                window: false,
            });

            let [[{ number }]] = await connection.query(
                `SELECT IFNULL(MAX(CAST(SUBSTRING(invoice_number , 4) AS UNSIGNED)), 1000) + 1 AS number FROM dispose_products`,
            );

            // The header is built from its known fields, never bound as the body is:
            // `SET ?` with the body let a caller write any column (is_deleted,
            // dispose_id, ...). Same keys, in the order the dialog sends them.
            const header = {
                dispose_datetime,
                products_number: toHeaderNumber(
                    info.products_number,
                    "products_number",
                ),
                total_count: toHeaderNumber(info.total_count, "total_count"),
                total_cost: toHeaderNumber(info.total_cost, "total_cost"),
                database_id,
                invoice_number: `DIS${number.toString().padStart(4, "0")}`,
            };

            const [result] = await connection.query(
                `INSERT INTO dispose_products SET ?`,
                header,
            );
            let dispose_items = products.map((product) => [
                result.insertId,
                product.product_id,
                product.quantity,
                product.unit_cost,
            ]);

            await connection.query(
                `INSERT INTO dispose_products_items ( dispose_id, product_id, quantity, unit_cost ) VALUES ?`,
                [dispose_items],
            );

            const query = `INSERT INTO inventory_transactions (database_id, product_id_fk, transaction_type, transaction_datetime, quantity, order_id_fk)
			VALUES ?;`;

            const values = products.map((product) => [
                database_id,
                product.product_id,
                "DISPOSE",
                dispose_datetime,
                -product.quantity,
                result.insertId,
            ]);

            await connection.query(query, [values]);

            await connection.commit();
            return result.insertId;
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }
}

module.exports = UserProduct;
