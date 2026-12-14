const express = require("express");
const route = express.Router();
const checkAccessWithSecretKey = require("../../checkAccess");
const { authenticateSubscriptionUser } = require("../../util/premiumAccess");
const subscriptionController = require("../../controllers/client/subscription.controller");

// GET /api/subscriptions/plans
route.get("/plans", checkAccessWithSecretKey(), subscriptionController.getPlans);

// POST /api/subscriptions/create
route.post(
  "/create",
  checkAccessWithSecretKey(),
  authenticateSubscriptionUser,
  subscriptionController.createSubscription
);

// POST /api/subscriptions/verify
route.post(
  "/verify",
  checkAccessWithSecretKey(),
  authenticateSubscriptionUser,
  subscriptionController.verifySubscription
);

// GET /api/subscriptions/my-subscription
route.get(
  "/my-subscription",
  checkAccessWithSecretKey(),
  authenticateSubscriptionUser,
  subscriptionController.getMySubscription
);

// PUT /api/subscriptions/cancel
route.put(
  "/cancel",
  checkAccessWithSecretKey(),
  authenticateSubscriptionUser,
  subscriptionController.cancelSubscription
);

// POST /api/subscriptions/retry
route.post(
  "/retry",
  checkAccessWithSecretKey(),
  authenticateSubscriptionUser,
  subscriptionController.retrySubscriptionPayment
);

// GET /api/subscriptions/payment-history
route.get(
  "/payment-history",
  checkAccessWithSecretKey(),
  authenticateSubscriptionUser,
  subscriptionController.getPaymentHistory
);

module.exports = route;
