const express = require("express");
const route = express.Router();
const webhookController = require("../../controllers/client/webhook.controller");

// POST /api/webhooks/razorpay
route.post("/razorpay", webhookController.handleRazorpayWebhook);

module.exports = route;
