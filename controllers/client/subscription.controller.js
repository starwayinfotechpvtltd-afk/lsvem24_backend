const mongoose = require("mongoose");
const PremiumPlan = require("../../models/premiumPlan.model");
const Subscription = require("../../models/subscription.model");
const SubscriptionPayment = require("../../models/subscriptionPayment.model");
const PremiumPlanHistory = require("../../models/premiumPlanHistory.model");
const User = require("../../models/user.model");
const {
  ensureRazorpayPlan,
  createRazorpaySubscription,
  fetchRazorpaySubscription,
  cancelRazorpaySubscription,
  verifySubscriptionCheckoutSignature,
  getTrialDays,
  isTrialCancelImmediatePolicy,
  computeNextBillingPeriod,
} = require("../../util/razorpaySubscriptionService");
const {
  evaluateSubscriptionAccess,
  applyRazorpayStateToSubscription,
  syncUserFromSubscription,
  syncUserSubscriptionStatus,
} = require("../../util/premiumAccess");
const {
  notifyTrialActivated,
  notifyFirstPaymentSuccess,
  notifySubscriptionCancelled,
} = require("../../util/subscriptionNotificationService");

function formatSubscriptionResponse(subscription, access) {
  if (!subscription) return null;
  const evalAccess = access || evaluateSubscriptionAccess(subscription);
  return {
    id: subscription._id,
    userId: subscription.userId,
    premiumPlanId: subscription.premiumPlanId,
    razorpaySubscriptionId: subscription.razorpaySubscriptionId,
    razorpayPlanId: subscription.razorpayPlanId,
    planName: subscription.planName,
    productKey: subscription.productKey,
    planBenefit: subscription.planBenefit || [],
    amount: subscription.amount,
    currency: subscription.currency,
    billingCycle: subscription.billingCycle,
    status: subscription.status,
    autoRenew: subscription.autoRenew,
    cancelAtCycleEnd: subscription.cancelAtCycleEnd,
    cancelledDuringTrial: subscription.cancelledDuringTrial,
    hasUsedFreeTrial: subscription.hasUsedFreeTrial,
    trialStartAt: subscription.trialStartAt,
    trialEndAt: subscription.trialEndAt,
    currentPeriodStart: subscription.currentPeriodStart,
    currentPeriodEnd: subscription.currentPeriodEnd,
    nextBillingAt: subscription.nextBillingAt,
    gracePeriodEndsAt: subscription.gracePeriodEndsAt,
    cancelledAt: subscription.cancelledAt,
    cancellationReason: subscription.cancellationReason,
    lastPaymentId: subscription.lastPaymentId,
    lastPaymentStatus: subscription.lastPaymentStatus,
    lastFailureReason: subscription.lastFailureReason,
    paidCount: subscription.paidCount || 0,
    shortUrl: subscription.shortUrl,
    hasPremiumAccess: Boolean(evalAccess.hasAccess),
    accessEndsAt: evalAccess.accessEndsAt,
    accessReason: evalAccess.reason,
    isInTrial: Boolean(evalAccess.isInTrial),
    isInGracePeriod: Boolean(evalAccess.isInGracePeriod),
    createdAt: subscription.createdAt,
    updatedAt: subscription.updatedAt,
  };
}

/**
 * GET /api/subscriptions/plans
 * Fetch available monthly and yearly premium subscription plans, plus user's trial eligibility if userId supplied.
 */
exports.getPlans = async (req, res) => {
  try {
    const plans = await PremiumPlan.find({ isActive: true }).sort({ billingCycle: 1, amount: 1 }).lean();

    let eligibleForFreeTrial = true;
    let hasUsedFreeTrial = false;
    let hasPremium = false;
    let currentSubscription = null;

    const userId = req.query.userId || req.headers["x-user-id"];
    if (userId && mongoose.Types.ObjectId.isValid(userId)) {
      const syncResult = await syncUserSubscriptionStatus(userId, { fetchRemoteIfStale: true });
      if (syncResult.user) {
        const priorTrialSub = await Subscription.exists({
          userId: syncResult.user._id,
          hasUsedFreeTrial: true,
        });
        hasUsedFreeTrial = Boolean(syncResult.user.hasUsedFreeTrial || priorTrialSub);
        eligibleForFreeTrial = !hasUsedFreeTrial;
        hasPremium = syncResult.hasPremium;
        currentSubscription = formatSubscriptionResponse(syncResult.subscription, syncResult.access);
      }
    }

    const defaultTrialDays = getTrialDays();
    const formattedPlans = plans.map((p) => ({
      ...p,
      planName: p.planName || (p.billingCycle === "yearly" ? "Yearly Premium" : "Monthly Premium"),
      billingCycle: p.billingCycle || (p.validity >= 360 || p.validityType === "year" ? "yearly" : "monthly"),
      currency: p.currency || process.env.RAZORPAY_CURRENCY || "INR",
      trialDays: eligibleForFreeTrial ? (typeof p.trialDays === "number" ? p.trialDays : defaultTrialDays) : 0,
    }));

    return res.status(200).json({
      status: true,
      message: "Subscription plans fetched successfully.",
      plans: formattedPlans,
      eligibleForFreeTrial,
      hasUsedFreeTrial,
      trialDays: eligibleForFreeTrial ? defaultTrialDays : 0,
      hasPremium,
      currentSubscription,
      trialCancelRevokeImmediately: isTrialCancelImmediatePolicy(),
    });
  } catch (error) {
    console.error("getPlans error:", error);
    return res.status(500).json({
      status: false,
      message: error.message || "Internal Server Error",
    });
  }
};

/**
 * POST /api/subscriptions/create
 * Creates a Razorpay Subscription with a 2-day free trial (if eligible) via start_at.
 */
exports.createSubscription = async (req, res) => {
  try {
    const user = req.currentUser;
    const { premiumPlanId } = req.body;

    if (!premiumPlanId || !mongoose.Types.ObjectId.isValid(premiumPlanId)) {
      return res.status(400).json({
        status: false,
        message: "Valid premiumPlanId is required.",
      });
    }

    const plan = await PremiumPlan.findOne({ _id: premiumPlanId, isActive: true });
    if (!plan) {
      return res.status(404).json({
        status: false,
        message: "Premium plan not found or inactive.",
      });
    }

    // Sync existing subscription state first
    const syncResult = await syncUserSubscriptionStatus(user._id, { fetchRemoteIfStale: true });
    const existingSub = syncResult.subscription;

    if (existingSub) {
      const existingAccess = syncResult.access;
      if (["trialing", "active"].includes(existingSub.status) || (existingSub.status === "cancelled" && existingAccess.hasAccess)) {
        return res.status(409).json({
          status: false,
          code: "SUBSCRIPTION_ALREADY_ACTIVE",
          message: "You already have an active premium subscription or trial.",
          subscription: formatSubscriptionResponse(existingSub, existingAccess),
        });
      }

      if (existingSub.status === "pending") {
        return res.status(409).json({
          status: false,
          code: "SUBSCRIPTION_PAYMENT_PENDING",
          message: "You have a pending subscription payment. Please retry or cancel it before creating a new one.",
          subscription: formatSubscriptionResponse(existingSub, existingAccess),
        });
      }

      // Reuse recent uncompleted checkout for the same plan to avoid duplicate subscriptions
      if (
        existingSub.status === "created" &&
        existingSub.premiumPlanId.toString() === plan._id.toString() &&
        Date.now() - new Date(existingSub.createdAt).getTime() < 30 * 60 * 1000
      ) {
        return res.status(200).json({
          status: true,
          message: "Resuming existing subscription checkout.",
          subscription: formatSubscriptionResponse(existingSub),
          checkout: {
            keyId: process.env.RAZORPAY_KEY_ID,
            razorpaySubscriptionId: existingSub.razorpaySubscriptionId,
            razorpayPlanId: existingSub.razorpayPlanId,
            planName: existingSub.planName,
            amount: existingSub.amount,
            amountInPaise: existingSub.amountInPaise,
            currency: existingSub.currency,
            billingCycle: existingSub.billingCycle,
            eligibleForTrial: existingSub.trialEndAt != null,
            trialDays: existingSub.trialEndAt
              ? Math.max(0, Math.round((new Date(existingSub.trialEndAt) - new Date(existingSub.trialStartAt || existingSub.createdAt)) / 86400000))
              : 0,
            shortUrl: existingSub.shortUrl,
          },
        });
      }
    }

    // Strict server-side check: user can claim free trial only once
    const priorTrialUsed =
      Boolean(user.hasUsedFreeTrial) ||
      Boolean(
        await Subscription.exists({
          userId: user._id,
          hasUsedFreeTrial: true,
        })
      );

    const eligibleForTrial = !priorTrialUsed;
    const configuredTrialDays = typeof plan.trialDays === "number" ? plan.trialDays : getTrialDays();
    const trialDays = eligibleForTrial ? configuredTrialDays : 0;

    const billingCycle = plan.billingCycle === "yearly" ? "yearly" : "monthly";
    const currency = (plan.currency || process.env.RAZORPAY_CURRENCY || "INR").toUpperCase();
    const amountInPaise = Math.round(Number(plan.amount) * 100);

    const razorpayPlanId = await ensureRazorpayPlan(plan);
    const rzpSubscription = await createRazorpaySubscription({
      razorpayPlanId,
      billingCycle,
      trialDays,
      user,
      premiumPlan: plan,
    });

    const now = new Date();
    const trialStartAt = trialDays > 0 ? now : null;
    const trialEndAt =
      trialDays > 0 && rzpSubscription.start_at
        ? new Date(rzpSubscription.start_at * 1000)
        : trialDays > 0
        ? new Date(now.getTime() + trialDays * 24 * 60 * 60 * 1000)
        : null;

    const subscription = await Subscription.create({
      userId: user._id,
      premiumPlanId: plan._id,
      razorpaySubscriptionId: rzpSubscription.id,
      razorpayPlanId,
      shortUrl: rzpSubscription.short_url || null,
      planName: plan.planName || (billingCycle === "yearly" ? "Yearly Premium" : "Monthly Premium"),
      productKey: plan.productKey || null,
      planBenefit: plan.planBenefit || [],
      amount: plan.amount,
      amountInPaise,
      currency,
      billingCycle,
      trialStartAt,
      trialEndAt,
      nextBillingAt: trialEndAt,
      status: "created",
      autoRenew: true,
      hasUsedFreeTrial: false, // Marked true only after Razorpay mandate authorization is verified
    });

    return res.status(201).json({
      status: true,
      message: eligibleForTrial
        ? `Subscription created with ${trialDays}-day free trial. Complete Razorpay authorization to activate.`
        : "Subscription created. Complete Razorpay authorization to activate.",
      subscription: formatSubscriptionResponse(subscription),
      checkout: {
        keyId: process.env.RAZORPAY_KEY_ID,
        razorpaySubscriptionId: rzpSubscription.id,
        razorpayPlanId,
        planName: subscription.planName,
        amount: subscription.amount,
        amountInPaise: subscription.amountInPaise,
        currency: subscription.currency,
        billingCycle: subscription.billingCycle,
        eligibleForTrial,
        trialDays,
        trialStartAt,
        trialEndAt,
        shortUrl: subscription.shortUrl,
      },
    });
  } catch (error) {
    console.error("createSubscription error:", error);
    return res.status(500).json({
      status: false,
      message: error.error?.description || error.message || "Failed to create Razorpay subscription.",
    });
  }
};

/**
 * POST /api/subscriptions/verify
 * Verifies Razorpay Checkout response signature AND fetches authoritative state from Razorpay API.
 */
exports.verifySubscription = async (req, res) => {
  try {
    const user = req.currentUser;
    const { razorpayPaymentId, razorpaySubscriptionId, razorpaySignature } = req.body;

    if (!razorpayPaymentId || !razorpaySubscriptionId || !razorpaySignature) {
      return res.status(400).json({
        status: false,
        message: "razorpayPaymentId, razorpaySubscriptionId, and razorpaySignature are required.",
      });
    }

    const subscription = await Subscription.findOne({ razorpaySubscriptionId });
    if (!subscription) {
      return res.status(404).json({
        status: false,
        message: "Subscription record not found.",
      });
    }

    if (subscription.userId.toString() !== user._id.toString()) {
      return res.status(403).json({
        status: false,
        message: "You are not authorized to verify this subscription.",
      });
    }

    const isValidSignature = verifySubscriptionCheckoutSignature({
      razorpayPaymentId,
      razorpaySubscriptionId,
      razorpaySignature,
    });

    if (!isValidSignature) {
      return res.status(400).json({
        status: false,
        message: "Invalid Razorpay subscription signature.",
      });
    }

    // Never trust client callback alone — fetch authoritative subscription status from Razorpay
    const rzpSub = await fetchRazorpaySubscription(razorpaySubscriptionId);
    const now = new Date();
    const nowSec = Math.floor(now.getTime() / 1000);

    applyRazorpayStateToSubscription(subscription, rzpSub, now);
    subscription.lastPaymentId = razorpayPaymentId;

    const isFutureTrial =
      rzpSub.status === "authenticated" &&
      typeof rzpSub.start_at === "number" &&
      rzpSub.start_at > nowSec;

    if (isFutureTrial) {
      subscription.status = "trialing";
      subscription.trialStartAt = subscription.trialStartAt || now;
      subscription.trialEndAt = new Date(rzpSub.start_at * 1000);
      subscription.currentPeriodStart = subscription.trialStartAt;
      subscription.currentPeriodEnd = subscription.trialEndAt;
      subscription.nextBillingAt = subscription.trialEndAt;
      subscription.hasUsedFreeTrial = true;
      subscription.lastPaymentStatus = "authorized";

      await SubscriptionPayment.findOneAndUpdate(
        { razorpayPaymentId },
        {
          $setOnInsert: {
            userId: user._id,
            subscriptionId: subscription._id,
            razorpaySubscriptionId,
            razorpayPaymentId,
            amount: 0,
            currency: subscription.currency,
            status: "authorized",
            billingCycleNumber: 0,
            paymentMethod: rzpSub.payment_method || null,
            isTrialAuth: true,
            paidAt: now,
          },
        },
        { upsert: true, new: true }
      );
    } else if (rzpSub.status === "active" || rzpSub.status === "authenticated") {
      subscription.status = "active";
      subscription.lastPaymentStatus = "captured";
      subscription.paidCount = Math.max(1, subscription.paidCount || rzpSub.paid_count || 1);

      if (!subscription.currentPeriodStart || !subscription.currentPeriodEnd) {
        const { start, end } = computeNextBillingPeriod(subscription.billingCycle, now);
        subscription.currentPeriodStart = start;
        subscription.currentPeriodEnd = end;
        subscription.nextBillingAt = end;
      }

      const existingPayment = await SubscriptionPayment.findOne({ razorpayPaymentId });
      if (!existingPayment) {
        await SubscriptionPayment.create({
          userId: user._id,
          subscriptionId: subscription._id,
          razorpaySubscriptionId,
          razorpayPaymentId,
          amount: subscription.amount,
          currency: subscription.currency,
          status: "captured",
          billingCycleNumber: subscription.paidCount,
          paymentMethod: rzpSub.payment_method || null,
          isTrialAuth: false,
          paidAt: now,
        });

        await PremiumPlanHistory.create({
          userId: user._id,
          premiumPlanId: subscription.premiumPlanId,
          paymentGateway: "razorPay",
          date: now.toISOString(),
        });
      }
    }

    await subscription.save();
    const syncResult = await syncUserFromSubscription(user, subscription, now);

    if (subscription.status === "trialing") {
      await notifyTrialActivated(user, subscription);
    } else if (subscription.status === "active") {
      await notifyFirstPaymentSuccess(user, subscription, razorpayPaymentId);
    }

    return res.status(200).json({
      status: true,
      message:
        subscription.status === "trialing"
          ? "2-day free trial activated successfully."
          : "Subscription verified and activated.",
      subscription: formatSubscriptionResponse(syncResult.subscription, syncResult.access),
    });
  } catch (error) {
    console.error("verifySubscription error:", error);
    return res.status(500).json({
      status: false,
      message: error.error?.description || error.message || "Failed to verify subscription.",
    });
  }
};

/**
 * GET /api/subscriptions/my-subscription
 * Returns the current user's subscription details, trial info, billing dates, status, and renewal state.
 */
exports.getMySubscription = async (req, res) => {
  try {
    const user = req.currentUser;
    const syncResult = await syncUserSubscriptionStatus(user._id, { fetchRemoteIfStale: true });

    const priorTrialSub = await Subscription.exists({
      userId: syncResult.user._id,
      hasUsedFreeTrial: true,
    });
    const hasUsedFreeTrial = Boolean(syncResult.user.hasUsedFreeTrial || priorTrialSub);

    return res.status(200).json({
      status: true,
      message: "Subscription status fetched successfully.",
      hasPremium: syncResult.hasPremium,
      hasUsedFreeTrial,
      eligibleForFreeTrial: !hasUsedFreeTrial,
      trialCancelRevokeImmediately: isTrialCancelImmediatePolicy(),
      subscription: formatSubscriptionResponse(syncResult.subscription, syncResult.access),
    });
  } catch (error) {
    console.error("getMySubscription error:", error);
    return res.status(500).json({
      status: false,
      message: error.message || "Internal Server Error",
    });
  }
};

/**
 * PUT /api/subscriptions/cancel
 * Cancels subscription & disables automatic renewal on Razorpay.
 */
exports.cancelSubscription = async (req, res) => {
  try {
    const user = req.currentUser;
    const { subscriptionId, razorpaySubscriptionId, reason } = req.body || {};

    let subscription = null;
    if (subscriptionId && mongoose.Types.ObjectId.isValid(subscriptionId)) {
      subscription = await Subscription.findById(subscriptionId);
    } else if (razorpaySubscriptionId) {
      subscription = await Subscription.findOne({ razorpaySubscriptionId });
    } else if (user.activeSubscriptionId) {
      subscription = await Subscription.findById(user.activeSubscriptionId);
    } else {
      subscription = await Subscription.findOne({ userId: user._id }).sort({ createdAt: -1 });
    }

    if (!subscription) {
      return res.status(404).json({
        status: false,
        message: "No subscription found to cancel.",
      });
    }

    if (subscription.userId.toString() !== user._id.toString()) {
      return res.status(403).json({
        status: false,
        message: "Unauthorized: you can only cancel your own subscription.",
      });
    }

    if (["cancelled", "expired", "completed"].includes(subscription.status)) {
      const syncResult = await syncUserFromSubscription(user, subscription);
      return res.status(200).json({
        status: true,
        alreadyCancelled: true,
        message: "Subscription is already cancelled or ended.",
        subscription: formatSubscriptionResponse(syncResult.subscription, syncResult.access),
      });
    }

    const now = new Date();
    const isTrialOrUncharged =
      ["trialing", "authenticated", "created"].includes(subscription.status) &&
      (subscription.paidCount || 0) === 0;

    // Cancel on Razorpay:
    // - During trial / before first charge: cancel IMMEDIATELY (false) so no charge ever occurs.
    // - After paid charge: cancel at cycle end (true) so user keeps paid period without further auto-debit.
    if (subscription.razorpaySubscriptionId) {
      try {
        await cancelRazorpaySubscription(subscription.razorpaySubscriptionId, !isTrialOrUncharged);
      } catch (rzpErr) {
        const desc = rzpErr?.error?.description || rzpErr?.message || "";
        // If Razorpay rejects cancel_at_cycle_end (e.g., pending/halted), cancel immediately
        if (!isTrialOrUncharged && /cycle|status|cancel/i.test(desc)) {
          await cancelRazorpaySubscription(subscription.razorpaySubscriptionId, false);
        } else if (!/already cancelled|not cancellable/i.test(desc)) {
          throw rzpErr;
        }
      }
    }

    subscription.status = "cancelled";
    subscription.autoRenew = false;
    subscription.cancelledAt = now;
    subscription.nextBillingAt = null;
    subscription.cancellationReason = reason || "User requested cancellation";

    if (isTrialOrUncharged) {
      subscription.cancelledDuringTrial = true;
      subscription.cancelAtCycleEnd = false;
      if (isTrialCancelImmediatePolicy()) {
        subscription.currentPeriodEnd = now;
      }
    } else {
      subscription.cancelledDuringTrial = false;
      subscription.cancelAtCycleEnd = true;
    }

    await subscription.save();
    const syncResult = await syncUserFromSubscription(user, subscription, now);
    await notifySubscriptionCancelled(user, subscription);

    const accessEndsAt = syncResult.access?.accessEndsAt;
    const message = syncResult.access?.hasAccess && accessEndsAt
      ? `Subscription cancelled. Auto-renewal is off and your premium access continues until ${new Date(accessEndsAt).toDateString()}.`
      : "Subscription cancelled and auto-renewal disabled. No future charges will be made.";

    return res.status(200).json({
      status: true,
      message,
      trialCancelRevokeImmediately: isTrialCancelImmediatePolicy(),
      subscription: formatSubscriptionResponse(syncResult.subscription, syncResult.access),
    });
  } catch (error) {
    console.error("cancelSubscription error:", error);
    return res.status(500).json({
      status: false,
      message: error.error?.description || error.message || "Failed to cancel subscription.",
    });
  }
};

/**
 * POST /api/subscriptions/retry
 * Returns existing Razorpay subscription checkout / hosted payment link for pending or halted subscriptions
 * without creating a duplicate subscription.
 */
exports.retrySubscriptionPayment = async (req, res) => {
  try {
    const user = req.currentUser;
    const { subscriptionId } = req.body || {};

    let subscription = null;
    if (subscriptionId && mongoose.Types.ObjectId.isValid(subscriptionId)) {
      subscription = await Subscription.findById(subscriptionId);
    } else if (user.activeSubscriptionId) {
      subscription = await Subscription.findById(user.activeSubscriptionId);
    } else {
      subscription = await Subscription.findOne({ userId: user._id }).sort({ createdAt: -1 });
    }

    if (!subscription) {
      return res.status(404).json({
        status: false,
        message: "No subscription found.",
      });
    }

    if (subscription.userId.toString() !== user._id.toString()) {
      return res.status(403).json({
        status: false,
        message: "Unauthorized subscription access.",
      });
    }

    const rzpSub = await fetchRazorpaySubscription(subscription.razorpaySubscriptionId);
    applyRazorpayStateToSubscription(subscription, rzpSub, new Date());
    await subscription.save();
    const syncResult = await syncUserFromSubscription(user, subscription);

    return res.status(200).json({
      status: true,
      message: "Subscription payment recovery details fetched.",
      subscription: formatSubscriptionResponse(syncResult.subscription, syncResult.access),
      retry: {
        keyId: process.env.RAZORPAY_KEY_ID,
        razorpaySubscriptionId: subscription.razorpaySubscriptionId,
        shortUrl: subscription.shortUrl || rzpSub.short_url,
        status: subscription.status,
      },
    });
  } catch (error) {
    console.error("retrySubscriptionPayment error:", error);
    return res.status(500).json({
      status: false,
      message: error.error?.description || error.message || "Failed to fetch retry details.",
    });
  }
};

/**
 * GET /api/subscriptions/payment-history
 * Returns the authenticated user's subscription payment history.
 */
exports.getPaymentHistory = async (req, res) => {
  try {
    const user = req.currentUser;
    const payments = await SubscriptionPayment.find({ userId: user._id })
      .populate("subscriptionId", "planName billingCycle status")
      .sort({ paidAt: -1, createdAt: -1 })
      .lean();

    const formatted = payments.map((p) => ({
      id: p._id,
      subscriptionId: p.subscriptionId?._id || p.subscriptionId,
      planName: p.subscriptionId?.planName || "Premium Subscription",
      billingCycle: p.subscriptionId?.billingCycle || "monthly",
      razorpaySubscriptionId: p.razorpaySubscriptionId,
      razorpayPaymentId: p.razorpayPaymentId,
      razorpayInvoiceId: p.razorpayInvoiceId,
      amount: p.amount,
      currency: p.currency,
      status: p.status,
      billingCycleNumber: p.billingCycleNumber,
      paymentMethod: p.paymentMethod,
      failureReason: p.failureReason,
      isTrialAuth: Boolean(p.isTrialAuth),
      paidAt: p.paidAt || p.createdAt,
    }));

    return res.status(200).json({
      status: true,
      message: "Subscription payment history fetched successfully.",
      payments: formatted,
    });
  } catch (error) {
    console.error("getPaymentHistory error:", error);
    return res.status(500).json({
      status: false,
      message: error.message || "Internal Server Error",
    });
  }
};
