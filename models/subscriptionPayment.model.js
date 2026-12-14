const mongoose = require("mongoose");

const subscriptionPaymentSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    subscriptionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Subscription",
      required: true,
      index: true,
    },
    razorpaySubscriptionId: {
      type: String,
      required: true,
      index: true,
    },
    razorpayPaymentId: {
      type: String,
      unique: true,
      sparse: true,
      trim: true,
    },
    razorpayInvoiceId: {
      type: String,
      default: null,
    },
    razorpayOrderId: {
      type: String,
      default: null,
    },
    amount: {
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
    status: {
      type: String,
      enum: ["authorized", "captured", "failed", "refunded"],
      required: true,
      index: true,
    },
    billingCycleNumber: {
      type: Number,
      default: 0,
    },
    paymentMethod: {
      type: String,
      default: null,
    },
    failureReason: {
      type: String,
      default: null,
    },
    isTrialAuth: {
      type: Boolean,
      default: false,
    },
    paidAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

subscriptionPaymentSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model("SubscriptionPayment", subscriptionPaymentSchema);
