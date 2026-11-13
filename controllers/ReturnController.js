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

// A positive whole number (a JSON number or a digit string): ids bound to `?`, where
// mysql2 renders an object as SQL
const isId = (v) =>
    (typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v))) &&
    Number.isSafeInteger(Number(v)) &&
    Number(v) > 0;

// The refund's voucher total and lines are DECIMAL(10,2), which keeps cents only (as
// Payment.controller checks a payment's amount)
const MAX_CENTS = 9999999999;

// The refund paid with the return ("Returned Payment", sent only when not zero): a
// positive amount like any payment (Payment.controller's checks: from 0.01 to
// 99,999,999.99, stored in cents), and the return's own customer — the body's
// payment.customer_id and payment_date are not used; the model checks it is one of the
// tenant's live customers. Returns the clean refund, null when none was sent, or
// { error } (400).
const refundOf = (payment, order) => {
    if (!payment) return null;
    const amount =
        typeof payment === "object" &&
        (typeof payment.amount === "string" ||
            typeof payment.amount === "number")
            ? Number(payment.amount)
            : NaN;
    const cents = Math.round(amount * 100);
    if (!Number.isFinite(amount) || cents < 1 || cents > MAX_CENTS) {
        return { error: "Invalid returned payment amount" };
    }
    if (!isId(order.customer_id)) {
        return { error: "Select a customer for the returned payment" };
    }
    return { amount: cents / 100 };
};

// A route id (a digit string), else null
const toParamId = (value) => (isId(value) ? Number(value) : null);

exports.addReturn = async (req, res, next) => {
    const { database_id } = req.user;
    const order = req.body?.invoice;
    if (!isOrder(order)) return res.status(400).send(NO_ITEMS);
    const payment = refundOf(req.body.payment, order);
    if (payment?.error) return res.status(400).send({ message: payment.error });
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

// The refund paid with a return, if any (the link rule of models/ReturnRefund.js): the
// client asks it before a delete, to ask the user whether the payment goes too.
// 200 { refund: { journal_id, journal_number, amount, money_account, payment_date } |
// null }; 404 when the return is not a live one of this tenant.
exports.getReturnRefund = async (req, res, next) => {
    try {
        const { database_id } = req.user;
        const order_id = toParamId(req.params.order_id);
        const result =
            order_id && (await ReturnModel.getReturnRefund(database_id, order_id));
        if (!result) {
            return res.status(404).json({ message: "Return not found" });
        }
        res.status(200).json(result);
    } catch (error) {
        next(error);
    }
};

// ?refund=delete also deletes the return's refund (the user was asked); keep, or no
// choice at all (older apps), leaves it as before. With delete, &refund_id= names the
// refund the user was shown: it is deleted only while it is still the return's (else
// 409, nothing deleted).
const REFUND_CHOICES = ["delete", "keep"];

exports.deleteReturn = async (req, res, next) => {
    const { database_id } = req.user;
    const order_id = req.params.order_id;
    const choice = req.query.refund ?? "keep";
    const { refund_id } = req.query;
    const refundId = refund_id === undefined ? null : toParamId(refund_id);
    if (
        !REFUND_CHOICES.includes(choice) ||
        (refund_id !== undefined && !refundId)
    ) {
        return res.status(400).json({ message: "Invalid refund choice" });
    }

    try {
        await ReturnModel.deleteReturn(
            database_id,
            order_id,
            choice === "delete",
            refundId,
        );
        res.status(200).json({ message: "Order deleted successfully" });
    } catch (error) {
        next(error);
    }
};
