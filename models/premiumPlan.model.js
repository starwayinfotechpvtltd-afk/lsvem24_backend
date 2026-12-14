const mongoose = require("mongoose");

const premiumPlanSchema = new mongoose.Schema(
  {
    planName: { type: String, default: "Premium Plan", trim: true },
    planGroup: { type: String, default: "normal_user", trim: true },
    billingCycle: {
      type: String,
      enum: ["monthly", "yearly"],
      default: "monthly",
    },
    amount: { type: Number, default: 0 },
    currency: { type: String, default: "INR", uppercase: true, trim: true },
    validity: { type: Number, default: 0 },
    validityType: { type: String, default: null },
    planBenefit: { type: Array },
    productKey: { type: String, default: null },
    razorpayPlanId: { type: String, default: null, trim: true },
    trialDays: { type: Number, default: 2, min: 0 },
    isActive: { type: Boolean, default: true },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

module.exports = mongoose.model("PremiumPlan", premiumPlanSchema);
