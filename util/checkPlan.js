//import model
const PremiumPlan = require("../models/premiumPlan.model");
const Subscription = require("../models/subscription.model");
const User = require("../models/user.model");
const { syncUserSubscriptionStatus } = require("./premiumAccess");

//momemt
const moment = require("moment");

//check user plan is expired or not
const checkPlan = async (userId, res) => {
  console.log("Inside checkPlan userId", userId);

  const user = await User.findById(userId);
  if (!user) {
    if (res) {
      return res.status(200).json({ status: false, message: "user does not found!" });
    }
    return null;
  }

  if (user.isBlock) {
    if (res) {
      return res.status(200).json({ status: false, message: "you are blocked by admin!" });
    }
    return user;
  }


  // =========================================
    // 1. LIFETIME PREMIUM CHECK
    // =========================================

if (user.isLifetimePremium === true) {
  user.isPremiumPlan = true;
  user.isPremium = true;

  if (user.isModified()) {
    await user.save();
  }

  return user;
}

  // If user has a Razorpay subscription record, use server-authoritative subscription sync
  const hasSub = user.activeSubscriptionId || (await Subscription.exists({ userId: user._id }));
  if (hasSub) {
    const syncResult = await syncUserSubscriptionStatus(user._id, { fetchRemoteIfStale: false });
    return syncResult.user || user;
  }

  if (user.plan.planStartDate !== null && user.plan.premiumPlanId !== null) {
    const plan = await PremiumPlan.findById(user.plan.premiumPlanId);
    if (!plan) {
      if (res) {
        return res.status(200).json({ status: false, message: "premiumPlan does not found for that user!" });
      }
      return user;
    }

    const vType = (plan.validityType || "").toLowerCase();

    if (vType.startsWith("day")) {
      const currentDate = moment();
      const planStartDate = moment(user.plan.planStartDate);

      const diffTime = currentDate.diff(planStartDate, "days");
      console.log("diffTime in day: ", diffTime);

      if (diffTime > plan.validity) {
        user.isPremiumPlan = false;
        user.isPremium = false;
        user.plan.planStartDate = null;
        user.plan.planEndDate = null;
        user.plan.premiumPlanId = null;
        user.plan.amount = 0;
        user.plan.validity = 0;
        user.plan.validityType = null;
        user.plan.planBenefit = [];
      }
    } else if (vType.startsWith("month")) {
      const diffTime = moment().diff(moment(user.plan.planStartDate), "month");
      console.log("diffTime in month: ", diffTime);

      if (diffTime >= plan.validity) {
        user.isPremiumPlan = false;
        user.isPremium = false;
        user.plan.planStartDate = null;
        user.plan.planEndDate = null;
        user.plan.premiumPlanId = null;
        user.plan.amount = 0;
        user.plan.validity = 0;
        user.plan.validityType = null;
        user.plan.planBenefit = [];
      }
    } else if (vType.startsWith("year")) {
      const diffTime = moment().diff(moment(user.plan.planStartDate), "year");
      console.log("diffTime in year: ", diffTime);

      if (diffTime >= plan.validity) {
        user.isPremiumPlan = false;
        user.isPremium = false;
        user.plan.planStartDate = null;
        user.plan.planEndDate = null;
        user.plan.premiumPlanId = null;
        user.plan.amount = 0;
        user.plan.validity = 0;
        user.plan.validityType = null;
        user.plan.planBenefit = [];
      }
    }
  }

  user.isPremium = Boolean(user.isPremiumPlan);
  await user.save();
  return user;
};

module.exports = { checkPlan };
