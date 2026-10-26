const ReturnModel = require("../models/ReturnModel");
const { actorId } = require("../models/OrderActors");
const { requestNow, handleDateError } = require("../utils/beirutTime");

// Every returned line must bring back a positive quantity: the model books it as a
// RETURN stock movement, so a negative line would REMOVE stock and post a negative
// credit. The clients block it — this is the server's own check.
const invalidQuantity = (items) =>
    Array.isArray(items) &&
    items.some((item) => {
        const qty = Number(item?.quantity);
        // whole units: the quantity columns are INT, so 0.4 would be stored as 0
        // while the line total is still computed from 0.4
        return !Number.isInteger(qty) || qty < 1;
    });

// The order and its items, checked before they are read: a body without them used to
// throw outside the try, which Express 4 does not catch, so the rejection went unhandled
// and stopped the process.
const isOrder = (order) =>
    order !== null &&
    typeof order === "object" &&
    !Array.isArray(order) &&
    Array.isArray(order.items);
const NO_ITEMS = { message: "The return has no items" };

exports.addReturn = async (req, res, next) => {
    const { database_id } = req.user;
    const order = req.body?.invoice;
    if (!isOrder(order)) return res.status(400).send(NO_ITEMS);
    const payment = req.body.payment;
    const items = order.items;
    delete order.items;
    if (invalidQuantity(items)) {
        return res
            .status(400)
            .send({ message: "Every item needs a whole quantity of 1 or more" });
    }

    try {
        // the date rules (window, now / 12:00:00) are applied by the model with this
        // request's Beirut stamp; a refused date is a 400 { code, message, field }
        const result = await ReturnModel.addReturn(
            database_id,
            order,
            items,
            payment,
            actorId(req.user),
            requestNow(req)
        );
        const new_order = await ReturnModel.getAddedOrderById(
            result.order,
            database_id
        );
        res.status(201).json(new_order);
    } catch (error) {
        handleDateError(error, res, next);
    }
};

exports.editReturn = async (req, res, next) => {
    const order = req.body;
    if (!isOrder(order)) return res.status(400).send(NO_ITEMS);
    const items = order.items;
    delete order.items;
    if (invalidQuantity(items)) {
        return res
            .status(400)
            .send({ message: "Every item needs a whole quantity of 1 or more" });
    }
    const { database_id } = req.user;

    try {
        const result = await ReturnModel.editReturn(
            database_id,
            order,
            items,
            actorId(req.user),
            requestNow(req)
        );
        res.status(200).json(result);
    } catch (error) {
        handleDateError(error, res, next);
    }
};

exports.deleteReturn = async (req, res, next) => {
    const { database_id } = req.user;
    const order_id = req.params.order_id;

    try {
        await ReturnModel.deleteReturn(database_id, order_id);
        res.status(200).json({ message: "Order deleted successfully" });
    } catch (error) {
        next(error);
    }
};
