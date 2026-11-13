const Payment = require("../models/PaymentModel");
const {
    requestNow,
    resolveNewDatetime,
    handleDateError,
} = require("../utils/beirutTime");

// One answer for a missing id, another tenant's voucher, a deleted one or a voucher
// that is not a payment (invoice, return, manual debt correction...), so ids cannot
// be probed.
const PAYMENT_NOT_FOUND = { message: "Payment not found" };
const CUSTOMER_NOT_FOUND = { message: "Customer not found" };

// Ids come from the URL or the JSON body; mysql2 expands an object bound to `?` into
// `key = value` SQL, so only a positive integer is let through to the queries.
const toId = (value) => {
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
};

// The same expansion applies to the other body values bound into SET/VALUES: an
// object `amount` would let the body write any voucher column (type, id, tenant).
// A payment must also be positive: a negative one raises the customer's debt,
// which is a manual debt correction (correct_debt), not a payment. Normalizes
// paymentData in place; returns an error message, or null when it is valid.
const isScalar = (value) =>
    typeof value === "string" || typeof value === "number";
// total_value and the item debit/credit are DECIMAL(10,2), which keeps cents only:
// MySQL would store 0.004 as a 0.00 payment and reject 99999999.995 as out of range
// (a 500). As Expense.controller and Transfer.controller check theirs.
const MAX_CENTS = 9999999999;
const checkPaymentBody = (paymentData, { moneyAccount }) => {
    // Edits echo total_value back, which mysql2 returns as a DECIMAL string ("75.00").
    // Checked and stored in cents, so what is written is what was validated.
    const amount = isScalar(paymentData.amount)
        ? Number(paymentData.amount)
        : NaN;
    const cents = Math.round(amount * 100);
    if (!Number.isFinite(amount) || cents < 1 || cents > MAX_CENTS) {
        return "Invalid amount";
    }
    paymentData.amount = cents / 100;

    if (moneyAccount) {
        // Cash or Whish only (the payment dialog's two options)
        const account = isScalar(paymentData.money_account)
            ? String(paymentData.money_account)
            : null;
        if (!Payment.MONEY_ACCOUNTS.includes(account)) {
            return "Invalid money account";
        }
        paymentData.money_account = account;
    }

    const { reference_number } = paymentData;
    if (reference_number != null && !isScalar(reference_number)) {
        return "Invalid reference number";
    }
    return null;
};

// The datetime of a new payment (date audit Q3/Q4): the dialog's date and time (its
// picker shows both), from the first day of last month up to now; none sent means now.
// A refused date throws a DateError (400 naming payment_date).
const newPaymentDate = (paymentData, now) =>
    resolveNewDatetime(paymentData.payment_date, {
        field: "payment_date",
        withTime: true,
        now,
    });

exports.addCustomerPayment = async (req, res, next) => {
    try {
        const { database_id } = req.user;
        const paymentData = req.body;
        const invalid = checkPaymentBody(paymentData, { moneyAccount: true });
        if (invalid) {
            return res.status(400).json({ message: invalid });
        }
        paymentData.payment_date = newPaymentDate(paymentData, requestNow(req));
        paymentData.account_id = toId(paymentData.account_id);
        const payment_id =
            paymentData.account_id &&
            (await Payment.addCustomerPayment(database_id, paymentData));
        if (!payment_id) {
            return res.status(404).json({ message: "Customer not found" });
        }

        const result = await Payment.fetchPaymentById(database_id, payment_id);

        res.status(200).json(result);
    } catch (error) {
        handleDateError(error, res, next);
    }
};

exports.editCustomerPayment = async (req, res, next) => {
    try {
        const { database_id } = req.user;
        const paymentData = req.body;
        const invalid = checkPaymentBody(paymentData, { moneyAccount: true });
        if (invalid) {
            return res.status(400).json({ message: invalid });
        }
        paymentData.journal_id = toId(paymentData.journal_id);
        const updated =
            paymentData.journal_id &&
            (await Payment.editCustomerPayment(
                database_id,
                paymentData,
                requestNow(req),
            ));
        if (!updated) {
            return res.status(404).json(PAYMENT_NOT_FOUND);
        }

        const result = await Payment.fetchPaymentById(
            database_id,
            paymentData.journal_id,
        );

        res.status(200).json(result);
    } catch (error) {
        handleDateError(error, res, next);
    }
};

// Returned payments (money paid back to a customer, models/ReturnRefund.js): open to
// every login of the tenant, like customer payments. Both answer the page's row.
exports.addReturnedPayment = async (req, res, next) => {
    try {
        const { database_id } = req.user;
        const paymentData = req.body;
        const invalid = checkPaymentBody(paymentData, { moneyAccount: true });
        if (invalid) {
            return res.status(400).json({ message: invalid });
        }
        paymentData.payment_date = newPaymentDate(paymentData, requestNow(req));
        paymentData.account_id = toId(paymentData.account_id);
        const payment_id =
            paymentData.account_id &&
            (await Payment.addReturnedPayment(database_id, paymentData));
        if (!payment_id) {
            return res.status(404).json(CUSTOMER_NOT_FOUND);
        }

        const result = await Payment.fetchReturnedPaymentById(
            database_id,
            payment_id,
        );

        res.status(200).json(result);
    } catch (error) {
        handleDateError(error, res, next);
    }
};

exports.editReturnedPayment = async (req, res, next) => {
    try {
        const { database_id } = req.user;
        const paymentData = req.body;
        const invalid = checkPaymentBody(paymentData, { moneyAccount: true });
        if (invalid) {
            return res.status(400).json({ message: invalid });
        }
        paymentData.journal_id = toId(paymentData.journal_id);
        // left out: the payment stays with its customer; anything sent must name one
        // (a malformed id is a customer that does not exist)
        const { account_id } = paymentData;
        paymentData.account_id =
            account_id === undefined || account_id === null || account_id === ""
                ? undefined
                : toId(account_id);
        const result =
            paymentData.journal_id &&
            (await Payment.editReturnedPayment(
                database_id,
                paymentData,
                requestNow(req),
            ));
        const { NOT_FOUND, NO_CUSTOMER, FOLLOWS_RETURN } = Payment.RETURNED_EDIT;
        if (!result || result.status === NOT_FOUND) {
            return res.status(404).json(PAYMENT_NOT_FOUND);
        }
        if (result.status === NO_CUSTOMER) {
            return res.status(404).json(CUSTOMER_NOT_FOUND);
        }
        if (result.status === FOLLOWS_RETURN) {
            return res.status(400).json({
                message: `This returned payment follows return ${result.return_number}: its date and customer change with the return.`,
            });
        }

        const row = await Payment.fetchReturnedPaymentById(
            database_id,
            paymentData.journal_id,
        );

        res.status(200).json(row);
    } catch (error) {
        handleDateError(error, res, next);
    }
};

exports.deletePayment = async (req, res, next) => {
    try {
        const { database_id, user_type } = req.user;
        const payment_id = toId(req.params.payment_id);
        // Customer payments and returned payments (also one that follows a return) are
        // deleted from their history pages by any user; supplier payments are an admin
        // feature, like the rest of /suppliers.
        const descriptions =
            user_type === "admin"
                ? [
                      Payment.CUSTOMER_PAYMENT,
                      Payment.RETURNED_PAYMENT,
                      Payment.SUPPLIER_PAYMENT,
                  ]
                : [Payment.CUSTOMER_PAYMENT, Payment.RETURNED_PAYMENT];
        const deleted =
            payment_id &&
            (await Payment.deletePayment(database_id, payment_id, descriptions));
        if (!deleted) {
            return res.status(404).json(PAYMENT_NOT_FOUND);
        }
        res.status(200).json();
    } catch (error) {
        next(error);
    }
};

exports.addSupplierPayment = async (req, res, next) => {
    try {
        const { database_id } = req.user;
        const paymentData = req.body;
        const invalid = checkPaymentBody(paymentData, { moneyAccount: false });
        if (invalid) {
            return res.status(400).json({ message: invalid });
        }
        paymentData.payment_date = newPaymentDate(paymentData, requestNow(req));
        paymentData.account_id = toId(paymentData.account_id);
        const created =
            paymentData.account_id &&
            (await Payment.addSupplierPayment(database_id, paymentData));
        if (!created) {
            return res.status(404).json({ message: "Supplier not found" });
        }
        res.status(200).json();
    } catch (error) {
        handleDateError(error, res, next);
    }
};

exports.editSupplierPayment = async (req, res, next) => {
    try {
        const { database_id } = req.user;
        const paymentData = req.body;
        const invalid = checkPaymentBody(paymentData, { moneyAccount: false });
        if (invalid) {
            return res.status(400).json({ message: invalid });
        }
        paymentData.journal_id = toId(paymentData.journal_id);
        const updated =
            paymentData.journal_id &&
            (await Payment.editSupplierPayment(
                database_id,
                paymentData,
                requestNow(req),
            ));
        if (!updated) {
            return res.status(404).json(PAYMENT_NOT_FOUND);
        }
        res.status(200).json();
    } catch (error) {
        handleDateError(error, res, next);
    }
};
