const mongoose = require("mongoose");

const SUBSCRIPTION_STATUSES = [
  "created",
  "trialing",
  "authenticated",
  "active",
  "pending",
  "halted",
  "cancelled",
  "completed",
  "expired",
];

const subscriptionSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    premiumPlanId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "PremiumPlan",
      required: true,
    },
    razorpaySubscriptionId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
    },
    razorpayPlanId: {
      type: String,
      required: true,
      trim: true,
    },
    razorpayCustomerId: {
      type: String,
      default: null,
      trim: true,
    },
    shortUrl: {
      type: String,
      default: null,
    },
    planName: {
      type: String,
      required: true,
      trim: true,
    },
    productKey: {
      type: String,
      default: null,
      trim: true,
    },
    planBenefit: {
      type: [String],
      default: [],
    },
    amount: {
      type: Number,
      required: true,
      min: 0,
    },
    amountInPaise: {
      type: Number,
      required: true,
      min: 0,
    },
    currency: {
      type: String,
      default: "INR",
      uppercase: true,
      trim: true,
    },
    billingCycle: {
      type: String,
      enum: ["monthly", "yearly"],
      required: true,
    },
    trialStartAt: {
      type: Date,
      default: null,
    },
    trialEndAt: {
      type: Date,
      default: null,
    },
    currentPeriodStart: {
      type: Date,
      default: null,
    },
    currentPeriodEnd: {
      type: Date,
      default: null,
    },
    nextBillingAt: {
      type: Date,
      default: null,
    },
    gracePeriodEndsAt: {
      type: Date,
      default: null,
    },
    status: {
      type: String,
      enum: SUBSCRIPTION_STATUSES,
      default: "created",
      index: true,
    },
    autoRenew: {
      type: Boolean,
      default: true,
    },
    cancelAtCycleEnd: {
      type: Boolean,
      default: false,
    },
    cancelledDuringTrial: {
      type: Boolean,
      default: false,
    },
    cancelledAt: {
      type: Date,
      default: null,
    },
    cancellationReason: {
      type: String,
      default: null,
    },
    lastPaymentId: {
      type: String,
      default: null,
    },
    lastPaymentStatus: {
      type: String,
      enum: [null, "authorized", "captured", "failed", "refunded"],
      default: null,
    },
    lastFailureReason: {
      type: String,
      default: null,
    },
    paidCount: {
      type: Number,
      default: 0,
    },
    hasUsedFreeTrial: {
      type: Boolean,
      default: false,
    },
    paymentMethod: {
      type: String,
      default: null,
    },
    notificationsSent: {
      type: [String],
      default: [],
    },
    lastWebhookEventAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

subscriptionSchema.index({ userId: 1, createdAt: -1 });
subscriptionSchema.index({ status: 1, trialEndAt: 1 });
subscriptionSchema.index({ status: 1, currentPeriodEnd: 1 });

module.exports = mongoose.model("Subscription", subscriptionSchema);
module.exports.SUBSCRIPTION_STATUSES = SUBSCRIPTION_STATUSES;
