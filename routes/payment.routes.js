const express = require("express");
const router = express.Router();
const { admin } = require("../middleware/auth");

const PaymentController = require("../controllers/Payment.controller");

router.post("/customer", PaymentController.addCustomerPayment);
router.put("/customer", PaymentController.editCustomerPayment);
// Returned payments (money paid back to a customer): open to users like customer
// payments; deleted through DELETE /:payment_id below.
router.post("/returned", PaymentController.addReturnedPayment);
router.put("/returned", PaymentController.editReturnedPayment);
// Supplier payments are an admin feature (the /suppliers router is admin-only and
// the supplier payment dialog lives under admin/suppliers).
router.post("/supplier", admin, PaymentController.addSupplierPayment);
router.put("/supplier", admin, PaymentController.editSupplierPayment);

// Open to users for customer and returned payments; the controller only lets admins
// delete supplier payments.
router.delete("/:payment_id", PaymentController.deletePayment);

module.exports = router;
