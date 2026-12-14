const PremiumPlan = require("../models/premiumPlan.model");

const defaultPlans = [
  {
    planName: "Basic Premium",
    planGroup: "normal_user",
    billingCycle: "monthly",
    amount: 199,
    currency: "INR",
    validity: 30,
    validityType: "days",
    trialDays: 2,
    productKey: "normal_user_plan_30d",
    planBenefit: [
      "Ad-free video streaming",
      "High quality HD download",
      "Background playback support",
    ],
    isActive: true,
  },
  {
    planName: "Basic Premium (Yearly)",
    planGroup: "normal_user",
    billingCycle: "yearly",
    amount: 1990,
    currency: "INR",
    validity: 365,
    validityType: "days",
    trialDays: 2,
    productKey: "normal_user_plan_365d",
    planBenefit: [
      "Ad-free video streaming",
      "High quality HD download",
      "Background playback support",
      "Save 2 months compared to monthly",
    ],
    isActive: true,
  },
  {
    planName: "Creator Premium",
    planGroup: "creator",
    billingCycle: "monthly",
    amount: 499,
    currency: "INR",
    validity: 30,
    validityType: "days",
    trialDays: 2,
    productKey: "creator_plan_30d",
    planBenefit: [
      "Ad-free video streaming",
      "High quality HD download",
      "Background playback support",
      "Single blue tick",
    ],
    isActive: true,
  },
  {
    planName: "Creator Premium (Yearly)",
    planGroup: "creator",
    billingCycle: "yearly",
    amount: 4990,
    currency: "INR",
    validity: 365,
    validityType: "days",
    trialDays: 2,
    productKey: "creator_plan_365d",
    planBenefit: [
      "Ad-free video streaming",
      "High quality HD download",
      "Background playback support",
      "Single blue tick",
      "Save 2 months compared to monthly",
    ],
    isActive: true,
  },
  {
    planName: "Celebrity Premium",
    planGroup: "celebrity",
    billingCycle: "monthly",
    amount: 1499,
    currency: "INR",
    validity: 30,
    validityType: "days",
    trialDays: 2,
    productKey: "celebrity_plan_30d",
    planBenefit: [
      "Ad-free video streaming",
      "High quality HD download",
      "Background playback support",
      "Yellow double tick",
    ],
    isActive: true,
  },
  {
    planName: "Celebrity Premium (Yearly)",
    planGroup: "celebrity",
    billingCycle: "yearly",
    amount: 14990,
    currency: "INR",
    validity: 365,
    validityType: "days",
    trialDays: 2,
    productKey: "celebrity_plan_365d",
    planBenefit: [
      "Ad-free video streaming",
      "High quality HD download",
      "Background playback support",
      "Yellow double tick",
      "Save 2 months compared to monthly",
    ],
    isActive: true,
  },
  {
    planName: "Business Premium",
    planGroup: "business",
    billingCycle: "monthly",
    amount: 1999,
    currency: "INR",
    validity: 30,
    validityType: "days",
    trialDays: 2,
    productKey: "business_plan_30d",
    planBenefit: [
      "Ad-free video streaming",
      "High quality HD download",
      "Background playback support",
      "Advanced audience insights",
      "Green badge",
    ],
    isActive: true,
  },
  {
    planName: "Business Premium (Yearly)",
    planGroup: "business",
    billingCycle: "yearly",
    amount: 19990,
    currency: "INR",
    validity: 365,
    validityType: "days",
    trialDays: 2,
    productKey: "business_plan_365d",
    planBenefit: [
      "Ad-free video streaming",
      "High quality HD download",
      "Background playback support",
      "Advanced audience insights",
      "Green badge",
      "Save 2 months compared to monthly",
    ],
    isActive: true,
  },
];

async function seedPremiumPlans() {
  try {
    for (const plan of defaultPlans) {
      await PremiumPlan.findOneAndUpdate(
        { productKey: plan.productKey },
        {
          $set: {
            planName: plan.planName,
            planGroup: plan.planGroup,
            billingCycle: plan.billingCycle,
            amount: plan.amount,
            currency: plan.currency,
            validity: plan.validity,
            validityType: plan.validityType,
            trialDays: plan.trialDays,
            planBenefit: plan.planBenefit,
            isActive: plan.isActive,
          },
          $setOnInsert: {
            productKey: plan.productKey,
            razorpayPlanId: null,
          },
        },
        { upsert: true, new: true }
      );
    }
    const validProductKeys = defaultPlans.map((p) => p.productKey);
    await PremiumPlan.deleteMany({ productKey: { $nin: validProductKeys } });
    console.log("✅ Seeded/synced monthly & yearly premium plans successfully in database");
  } catch (error) {
    console.error("Error seeding premium plans:", error);
  }
}

module.exports = seedPremiumPlans;

