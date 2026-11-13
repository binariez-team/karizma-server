const express = require("express");
const router = express.Router();

const HistoryController = require("../controllers/HistoryController");

router.get("/product/:id", HistoryController.getProductHistoryById);

// a customer's last 5 purchases of one product, fetched when the overlay opens
router.get(
    "/recent/:product_id/:customer_id",
    HistoryController.fetchRecentPurchases,
);

router.post("/sales/search", HistoryController.fetchSalesHistory);
router.post("/sales/details", HistoryController.fetchOrderItemsById);
router.get("/sales/:order_id/items", HistoryController.fetchSalesOrderItems);

router.post("/products/search", HistoryController.fetchProductsSalesHistory);

router.post("/return/search", HistoryController.fetchReturnHistory);
router.post("/returns/details", HistoryController.fetchReturnOrderItemsById);
router.get("/return/:order_id/items", HistoryController.fetchReturnOrderItems);

router.post("/payment/search", HistoryController.fetchPaymentHistory);
router.post(
    "/returned-payment/search",
    HistoryController.fetchReturnedPaymentHistory,
);
router.post("/dispose/search", HistoryController.fetchDisposeHistory);
router.post("/dispose-items/search", HistoryController.fetchDisposeItemsHistory);

module.exports = router;
