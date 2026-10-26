const PurchaseOrders = require("../models/PurchaseModel");
const { handleDateError } = require("../utils/beirutTime");

// add order
exports.addOrder = async (req, res, next) => {
    try {
        const order = req.body.invoice;
        const items = order.items;
        const payment = req.body.payment;
        const user = req.user;

        delete order.items;

        const result = await PurchaseOrders.addOrder(
            order,
            items,
            payment,
            user
        );

        const new_order = await PurchaseOrders.getAddedOrderById(result.order);
        res.status(201).json(new_order);
    } catch (error) {
        // a date that is not a real one, or in the future: 400 { code, message, field }
        handleDateError(error, res, next);
    }
};

// edit
exports.editOrder = async (req, res, next) => {
    try {
        const order = req.body;
        const items = order.items;
        delete order.items;

        const { database_id } = req.user;

        const result = await PurchaseOrders.editOrder(
            order,
            items,
            database_id
        );
        const new_order = await PurchaseOrders.getAddedOrderById(
            result.insertId
        );
        res.status(201).json(new_order);
    } catch (error) {
        next(error);
    }
};

// delete
exports.deleteOrder = async (req, res, next) => {
    try {
        const order_id = req.params.id;
        const { database_id } = req.user;
        const result = await PurchaseOrders.deleteOrder(order_id, database_id);
        res.status(200).json({
            message: "Order deleted successfully",
            cost_reversal: result,
        });
    } catch (error) {
        next(error);
    }
};
