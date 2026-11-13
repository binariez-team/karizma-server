const express = require("express");
const router = express.Router();

const ReturnController = require("../controllers/ReturnController");

router.post("", ReturnController.addReturn);
router.put("", ReturnController.editReturn);
// its refund, asked before a delete (?refund=delete|keep)
router.get("/:order_id/refund", ReturnController.getReturnRefund);
router.delete("/:order_id", ReturnController.deleteReturn);

module.exports = router;
