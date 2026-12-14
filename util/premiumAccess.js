const mongoose = require("mongoose");
const User = require("../models/user.model");
const Subscription = require("../models/subscription.model");
const PremiumPlan = require("../models/premiumPlan.model");
const {
  isTrialCancelImmediatePolicy,
  fetchRazorpaySubscription,
  getGracePeriodHours,
} = require("./razorpaySubscriptionService");
const {
  notifySubscriptionExpired,
} = require("./subscriptionNotificationService");

/**
 * Checks whether a user has lifetime premium access.
 */
function isLifetimePremiumUser(user) {
  return user?.isLifetimePremium === true;
}

/**
 * Pure evaluator for whether a Subscription document currently grants premium access.
 */
function evaluateSubscriptionAccess(subscription, now = new Date()) {
  if (!subscription) {
    return {
      hasAccess: false,
      accessEndsAt: null,
      reason: "no_subscription",
      isInTrial: false,
      isInGracePeriod: false,
    };
  }

  const trialCancelImmediate = isTrialCancelImmediatePolicy();
  const status = subscription.status;

  if (status === "trialing") {
    const end = subscription.trialEndAt || subscription.currentPeriodEnd;
    if (subscription.cancelledAt && trialCancelImmediate) {
      return {
        hasAccess: false,
        accessEndsAt: subscription.cancelledAt,
        reason: "trial_cancelled",
        isInTrial: false,
        isInGracePeriod: false,
      };
    }
    const valid = Boolean(end && new Date(end) > now);
    return {
      hasAccess: valid,
      accessEndsAt: end || null,
      reason: valid ? "trial_active" : "trial_ended",
      isInTrial: valid,
      isInGracePeriod: false,
    };
  }

  if (status === "authenticated") {
    if (subscription.trialEndAt && new Date(subscription.trialEndAt) > now) {
      return {
        hasAccess: true,
        accessEndsAt: subscription.trialEndAt,
        reason: "trial_active",
        isInTrial: true,
        isInGracePeriod: false,
      };
    }
    if (subscription.paidCount > 0 && subscription.currentPeriodEnd && new Date(subscription.currentPeriodEnd) > now) {
      return {
        hasAccess: true,
        accessEndsAt: subscription.currentPeriodEnd,
        reason: "paid_active",
        isInTrial: false,
        isInGracePeriod: false,
      };
    }
    return {
      hasAccess: false,
      accessEndsAt: null,
      reason: "awaiting_activation",
      isInTrial: false,
      isInGracePeriod: false,
    };
  }

  if (status === "active") {
    const end = subscription.currentPeriodEnd;
    const valid = !end || new Date(end) > now;
    return {
      hasAccess: valid,
      accessEndsAt: end || null,
      reason: valid ? "subscription_active" : "period_ended",
      isInTrial: false,
      isInGracePeriod: false,
    };
  }

  if (status === "cancelled") {
    if (subscription.cancelledDuringTrial) {
      if (trialCancelImmediate) {
        return {
          hasAccess: false,
          accessEndsAt: subscription.cancelledAt || now,
          reason: "trial_cancelled",
          isInTrial: false,
          isInGracePeriod: false,
        };
      }
      const trialEnd = subscription.trialEndAt || subscription.currentPeriodEnd;
      const valid = Boolean(trialEnd && new Date(trialEnd) > now);
      return {
        hasAccess: valid,
        accessEndsAt: trialEnd || null,
        reason: valid ? "cancelled_with_remaining_trial" : "expired",
        isInTrial: valid,
        isInGracePeriod: false,
      };
    }

    const periodEnd = subscription.currentPeriodEnd;
    const valid = Boolean(periodEnd && new Date(periodEnd) > now);
    return {
      hasAccess: valid,
      accessEndsAt: periodEnd || null,
      reason: valid ? "cancelled_with_remaining_period" : "expired",
      isInTrial: false,
      isInGracePeriod: false,
    };
  }

  if (status === "pending") {
    const graceEnd = subscription.gracePeriodEndsAt;
    const inGrace = Boolean(graceEnd && new Date(graceEnd) > now);
    return {
      hasAccess: inGrace,
      accessEndsAt: graceEnd || null,
      reason: inGrace ? "payment_pending_grace" : "payment_pending_expired",
      isInTrial: false,
      isInGracePeriod: inGrace,
    };
  }

  // created, halted, completed, expired
  return {
    hasAccess: false,
    accessEndsAt: subscription.currentPeriodEnd || subscription.trialEndAt || null,
    reason: status,
    isInTrial: false,
    isInGracePeriod: false,
  };
}

/**
 * Applies remote Razorpay subscription state onto a local Subscription document.
 */
function applyRazorpayStateToSubscription(subscription, rzpSub, now = new Date()) {
  if (!subscription || !rzpSub) return subscription;

  const rzpStatus = rzpSub.status;
  const startAt = rzpSub.start_at ? new Date(rzpSub.start_at * 1000) : null;
  const currentStart = rzpSub.current_start ? new Date(rzpSub.current_start * 1000) : null;
  const currentEnd = rzpSub.current_end ? new Date(rzpSub.current_end * 1000) : null;
  const chargeAt = rzpSub.charge_at ? new Date(rzpSub.charge_at * 1000) : null;

  if (rzpSub.short_url) subscription.shortUrl = rzpSub.short_url;
  if (rzpSub.customer_id) subscription.razorpayCustomerId = rzpSub.customer_id;
  if (rzpSub.payment_method) subscription.paymentMethod = rzpSub.payment_method;
  if (typeof rzpSub.paid_count === "number") {
    subscription.paidCount = Math.max(subscription.paidCount || 0, rzpSub.paid_count);
  }

  if (rzpStatus === "authenticated") {
    if (startAt && startAt > now) {
      subscription.status = "trialing";
      subscription.trialStartAt = subscription.trialStartAt || now;
      subscription.trialEndAt = startAt;
      subscription.currentPeriodStart = subscription.trialStartAt;
      subscription.currentPeriodEnd = startAt;
      subscription.nextBillingAt = startAt;
      subscription.hasUsedFreeTrial = true;
    } else {
      subscription.status = "authenticated";
    }
  } else if (rzpStatus === "active") {
    subscription.status = subscription.cancelAtCycleEnd ? "cancelled" : "active";
    if (currentStart) subscription.currentPeriodStart = currentStart;
    if (currentEnd) subscription.currentPeriodEnd = currentEnd;
    if (chargeAt) subscription.nextBillingAt = subscription.cancelAtCycleEnd ? null : chargeAt;
    subscription.gracePeriodEndsAt = null;
  } else if (rzpStatus === "pending") {
    subscription.status = "pending";
    if (!subscription.gracePeriodEndsAt) {
      const graceHours = getGracePeriodHours();
      subscription.gracePeriodEndsAt =
        graceHours > 0 ? new Date(now.getTime() + graceHours * 60 * 60 * 1000) : now;
    }
  } else if (rzpStatus === "halted") {
    subscription.status = "halted";
    subscription.gracePeriodEndsAt = null;
    subscription.nextBillingAt = null;
  } else if (rzpStatus === "cancelled") {
    subscription.status = "cancelled";
    subscription.autoRenew = false;
    subscription.nextBillingAt = null;
    if (!subscription.cancelledAt) subscription.cancelledAt = now;
    if (currentEnd) subscription.currentPeriodEnd = currentEnd;
  } else if (rzpStatus === "completed") {
    subscription.status = "completed";
    subscription.autoRenew = false;
    subscription.nextBillingAt = null;
  } else if (rzpStatus === "expired") {
    subscription.status = "expired";
    subscription.autoRenew = false;
    subscription.nextBillingAt = null;
  }

  return subscription;
}

/**
 * Synchronizes User fields (isPremium, isPremiumPlan, plan, activeSubscriptionId, hasUsedFreeTrial)
 * from the authoritative Subscription document.
 */
async function syncUserFromSubscription(user, subscription, now = new Date()) {
  if (!user) return { user: null, subscription: null, access: evaluateSubscriptionAccess(null, now) };

   // =========================================
  // LIFETIME PREMIUM PROTECTION
  // =========================================

  if (user.isLifetimePremium === true) {

    user.isPremiumPlan = true;
    user.isPremium = true;

    if (user.isModified()) {
      await user.save();
    }

    return {
      user,
      subscription,
      access: {
        hasAccess: true,
        accessEndsAt: null,
        reason: "lifetime_premium",
        isInTrial: false,
        isInGracePeriod: false,
      },
    };
  }



  if (!subscription) {
    if (user.activeSubscriptionId) {
      user.activeSubscriptionId = null;
    }
    return { user, subscription: null, access: evaluateSubscriptionAccess(null, now) };
  }

  let access = evaluateSubscriptionAccess(subscription, now);

  // Auto-transition expired cancelled/active/trialing subscriptions when end date has passed
  if (
    !access.hasAccess &&
    ["trialing", "active", "cancelled"].includes(subscription.status) &&
    access.accessEndsAt &&
    new Date(access.accessEndsAt) <= now
  ) {
    subscription.status = "expired";
    subscription.autoRenew = false;
    subscription.nextBillingAt = null;
    await subscription.save();
    access = evaluateSubscriptionAccess(subscription, now);
    await notifySubscriptionExpired(user, subscription);
  }

  user.isPremium = Boolean(access.hasAccess);
  user.isPremiumPlan = Boolean(access.hasAccess);
  user.activeSubscriptionId = subscription._id;
  if (subscription.hasUsedFreeTrial) {
    user.hasUsedFreeTrial = true;
  }

  if (access.hasAccess) {
    const startDate =
      subscription.currentPeriodStart || subscription.trialStartAt || subscription.createdAt || now;
    const endDate = access.accessEndsAt;
    user.plan = {
      planStartDate: new Date(startDate).toISOString(),
      planEndDate: endDate ? new Date(endDate).toISOString() : null,
      premiumPlanId: subscription.premiumPlanId,
      amount: subscription.amount,
      validity: subscription.billingCycle === "yearly" ? 365 : 30,
      validityType: "days",
      planBenefit: subscription.planBenefit || [],
      productKey: subscription.productKey || null,
    };
  } else {
    user.plan = {
      planStartDate: null,
      planEndDate: null,
      premiumPlanId: null,
      amount: 0,
      validity: 0,
      validityType: null,
      planBenefit: [],
      productKey: null,
    };
  }

  await user.save();

  return { user, subscription, access };
}

/**
 * Synchronizes a user's subscription & premium entitlement with server time (and optionally Razorpay API).
 */
async function syncUserSubscriptionStatus(userId, { fetchRemoteIfStale = false } = {}) {
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    return { user: null, subscription: null, hasPremium: false, access: evaluateSubscriptionAccess(null) };
  }

  const user = await User.findById(userId);

  if (!user || !user.isActive || user.isBlock) {
    return {
      user,
      subscription: null,
      hasPremium: false,
      access: evaluateSubscriptionAccess(null)
    };
  }

  // =========================================
  // LIFETIME PREMIUM PROTECTION
  // =========================================

  if (isLifetimePremiumUser(user)) {

    user.isPremiumPlan = true;
    user.isPremium = true;

    if (user.isModified()) {
      await user.save();
    }

    return {
      user,
      subscription: null,
      hasPremium: true,
      access: {
        hasAccess: true,
        accessEndsAt: null,
        reason: "lifetime_premium",
        isInTrial: false,
        isInGracePeriod: false
      }
    };
  }

  let subscription = null;
  if (user.activeSubscriptionId) {
    subscription = await Subscription.findById(user.activeSubscriptionId);
  }
  if (!subscription) {
    subscription = await Subscription.findOne({ userId: user._id }).sort({ createdAt: -1 });
  }

  if (!subscription) {
    // Legacy one-time plan fallback (when no Subscription doc exists)
    const now = new Date();
    let legacyHasAccess = Boolean(user.isPremiumPlan);
    if (legacyHasAccess && user.plan && user.plan.planEndDate) {
      const end = new Date(user.plan.planEndDate);
      if (!Number.isNaN(end.getTime()) && end <= now) {
        legacyHasAccess = false;
        user.isPremiumPlan = false;
        user.isPremium = false;
        user.plan = {
          planStartDate: null,
          planEndDate: null,
          premiumPlanId: null,
          amount: 0,
          validity: 0,
          validityType: null,
          planBenefit: [],
          productKey: null,
        };
        await user.save();
      } else if (user.isPremium !== legacyHasAccess) {
        user.isPremium = legacyHasAccess;
        await user.save();
      }
    } else if (user.isPremium !== legacyHasAccess) {
      user.isPremium = legacyHasAccess;
      await user.save();
    }

    return {
      user,
      subscription: null,
      hasPremium: legacyHasAccess,
      access: {
        hasAccess: legacyHasAccess,
        accessEndsAt: user.plan?.planEndDate ? new Date(user.plan.planEndDate) : null,
        reason: legacyHasAccess ? "legacy_plan_active" : "no_subscription",
        isInTrial: false,
        isInGracePeriod: false,
      },
    };
  }

  const now = new Date();
  const shouldSyncRemote =
    fetchRemoteIfStale &&
    subscription.razorpaySubscriptionId &&
    ((subscription.status === "trialing" &&
      subscription.trialEndAt &&
      now.getTime() > new Date(subscription.trialEndAt).getTime() + 60 * 1000) ||
      subscription.status === "pending" ||
      (subscription.status === "active" &&
        subscription.currentPeriodEnd &&
        now.getTime() > new Date(subscription.currentPeriodEnd).getTime() + 60 * 1000));

  if (shouldSyncRemote) {
    try {
      const rzpSub = await fetchRazorpaySubscription(subscription.razorpaySubscriptionId);
      applyRazorpayStateToSubscription(subscription, rzpSub, now);
      await subscription.save();
    } catch (err) {
      console.warn("[PremiumAccess] Remote Razorpay sync skipped:", err.message || err);
    }
  }

  const result = await syncUserFromSubscription(user, subscription, now);
  return {
    user: result.user,
    subscription: result.subscription,
    hasPremium: Boolean(result.access?.hasAccess),
    access: result.access,
  };
}

/**
 * Checks whether a user currently holds valid premium access (server-authoritative).
 */
async function checkUserPremiumAccess(userId) {
  const { user, subscription, hasPremium, access } = await syncUserSubscriptionStatus(userId, {
    fetchRemoteIfStale: false,
  });
  return { hasPremium, subscription, user, access };
}

/**
 * Cron helper to expire subscriptions past end dates & send trial-ending-soon reminders.
 */
async function runSubscriptionMaintenanceCron({ notifyTrialEndingSoon } = {}) {
  const now = new Date();

  // 1. Trial ending within next 24h reminders
  if (typeof notifyTrialEndingSoon === "function") {
    const in24Hours = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const endingTrials = await Subscription.find({
      status: "trialing",
      autoRenew: true,
      trialEndAt: { $gt: now, $lte: in24Hours },
      notificationsSent: { $ne: "trial_ending_soon" },
    }).limit(100);

    for (const sub of endingTrials) {
      const user = await User.findById(sub.userId);
      if (
        user &&
        user.isActive &&
        !user.isBlock &&
        !user.isLifetimePremium
      ) {
        await notifyTrialEndingSoon(user, sub);
      }
    }
  }

  // 2. Sync subscriptions whose trial/period/grace period has elapsed
  const dueSubs = await Subscription.find({
    $or: [
      { status: "trialing", trialEndAt: { $lte: now } },
      { status: "cancelled", currentPeriodEnd: { $lte: now } },
      { status: "cancelled", trialEndAt: { $lte: now } },
      { status: "active", currentPeriodEnd: { $lte: now } },
      { status: "pending", gracePeriodEndsAt: { $lte: now } },
    ],
  }).limit(200);

  for (const sub of dueSubs) {
    try {
      await syncUserSubscriptionStatus(sub.userId, { fetchRemoteIfStale: true });
    } catch (err) {
      console.error(`[SubscriptionCron] Failed to sync subscription ${sub._id}:`, err.message || err);
    }
  }
}

/**
 * Middleware: authenticates user identity from request & attaches req.currentUser.
 * Verifies user exists, is active, and is not blocked.
 */
async function authenticateSubscriptionUser(req, res, next) {
  try {
    const userId = req.body?.userId || req.query?.userId || req.headers["x-user-id"];
    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(401).json({
        status: false,
        message: "Valid userId is required for authentication.",
      });
    }

    const user = await User.findById(userId);
    if (!user || !user.isActive) {
      return res.status(401).json({
        status: false,
        message: "User not found or inactive.",
      });
    }

    if (user.isBlock) {
      return res.status(403).json({
        status: false,
        message: "Your account has been blocked by admin.",
      });
    }

    // Optional Firebase ID token verification if client supplies Bearer token
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith("Bearer ")) {
      const idToken = authHeader.slice(7).trim();
      if (idToken) {
        try {
          const firebaseAdmin = await require("./privateKey");
          if (firebaseAdmin && firebaseAdmin.apps && firebaseAdmin.apps.length > 0) {
            const decoded = await firebaseAdmin.auth().verifyIdToken(idToken);
            if (decoded?.email && user.email && decoded.email.toLowerCase() !== user.email.toLowerCase()) {
              return res.status(403).json({
                status: false,
                message: "Token identity does not match user.",
              });
            }
          }
        } catch (tokenErr) {
          return res.status(401).json({
            status: false,
            message: "Invalid authentication token.",
          });
        }
      }
    }

    req.currentUser = user;
    next();
  } catch (error) {
    console.error("authenticateSubscriptionUser error:", error);
    return res.status(500).json({
      status: false,
      message: error.message || "Internal Server Error",
    });
  }
}

/**
 * Middleware: enforces active premium access on protected premium endpoints.
 */
async function requirePremiumAccess(req, res, next) {
  try {
    const userId = req.currentUser?._id || req.body?.userId || req.query?.userId;
    if (!userId) {
      return res.status(401).json({ status: false, message: "Authentication required." });
    }

    const { hasPremium, subscription, access } = await checkUserPremiumAccess(userId);
    if (!hasPremium) {
      return res.status(403).json({
        status: false,
        code: "PREMIUM_REQUIRED",
        message: "Active premium membership is required to access this feature.",
        access,
      });
    }

    req.activeSubscription = subscription;
    req.premiumAccess = access;
    next();
  } catch (error) {
    console.error("requirePremiumAccess error:", error);
    return res.status(500).json({
      status: false,
      message: error.message || "Internal Server Error",
    });
  }
}

module.exports = {
  evaluateSubscriptionAccess,
  applyRazorpayStateToSubscription,
  syncUserFromSubscription,
  syncUserSubscriptionStatus,
  checkUserPremiumAccess,
  runSubscriptionMaintenanceCron,
  authenticateSubscriptionUser,
  requirePremiumAccess,
};
