const UserProduct = require("../models/UserStockModel");
const { handleDateError } = require("../utils/beirutTime");

exports.getAllProducts = async (req, res, next) => {
    try {
        const { database_id } = req.user;
        const rows = await UserProduct.getAll(database_id);
        res.status(200).json(rows);
    } catch (err) {
        next(err);
    }
};

exports.getProductById = async (req, res, next) => {
    try {
        const { database_id } = req.user;
        const product_id = req.params.id;
        const [product] = await UserProduct.getById(database_id, product_id);
        res.status(200).json(product);
    } catch (err) {
        next(err);
    }
};

exports.updateProduct = async (req, res, next) => {
    try {
        const { database_id } = req.user;
        const product_id = req.params.id;
        const prices = req.body;
        await UserProduct.update(database_id, product_id, prices);
        const [updatedProduct] = await UserProduct.getById(
            database_id,
            product_id
        );

        res.status(200).json(updatedProduct);
    } catch (err) {
        next(err);
    }
};

exports.updateVisibility = async (req, res, next) => {
    try {
        const { database_id } = req.user;
        const { product_ids, show_on_sell_page } = req.body;
        await UserProduct.updateVisibility(
            database_id,
            product_ids,
            show_on_sell_page
        );
        res.status(200).json({ message: "Visibility updated successfully!" });
    } catch (err) {
        next(err);
    }
};

exports.disposeProducts = async (req, res, next) => {
    try {
        const { database_id } = req.user;
        const info = req.body.info;
        const products = req.body.products;
        const result = await UserProduct.dispose(database_id, info, products);
        res.status(204).json(result);
    } catch (err) {
        // a date that is not a real one, or in the future: 400 { code, message, field }
        handleDateError(err, res, next);
    }
};

// PUT /user-stock/dispose and DELETE /user-stock/dispose/:id are retired (date audit
// D-24): the edit wrote an unlinked REVERSEDISPOSE row at MySQL's clock and the delete
// left it behind, inflating stock. No current screen calls them; History → Dispose
// edits and deletes through /dispose/:id. An old build gets this answer, nothing is
// written.
exports.disposeRetired = (req, res) => {
    res.status(410).json({
        message:
            "This screen is out of date. Edit or delete disposals from History → Dispose.",
    });
};
