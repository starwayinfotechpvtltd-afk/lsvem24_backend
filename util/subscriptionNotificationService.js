const adminPromise = require("./privateKey");
const Notification = require("../models/notification.model");
const Subscription = require("../models/subscription.model");
const moment = require("moment");

async function sendSubscriptionNotification({
  user,
  subscription,
  eventKey,
  title,
  message,
  data = {},
}) {
  if (!user || !subscription || !eventKey) return false;

  try {
    // Atomically claim notification slot to prevent duplicates across webhook retries
    const claim = await Subscription.updateOne(
      { _id: subscription._id, notificationsSent: { $ne: eventKey } },
      { $addToSet: { notificationsSent: eventKey } }
    );

    if (!claim || claim.modifiedCount === 0) {
      return false;
    }

    await Notification.create({
      userId: user._id,
      title,
      message,
      channelImage: user.image || null,
    });

    if (user.fcmToken && String(user.fcmToken).trim().length > 0) {
      try {
        const firebaseAdmin = await adminPromise;
        if (firebaseAdmin && firebaseAdmin.apps && firebaseAdmin.apps.length > 0) {
          await firebaseAdmin.messaging().send({
            token: user.fcmToken,
            notification: {
              title,
              body: message,
            },
            data: {
              type: "subscription",
              eventKey: String(eventKey),
              subscriptionId: subscription._id.toString(),
              razorpaySubscriptionId: subscription.razorpaySubscriptionId || "",
              status: subscription.status || "",
              ...Object.fromEntries(
                Object.entries(data).map(([k, v]) => [k, v == null ? "" : String(v)])
              ),
            },
          });
        }
      } catch (fcmErr) {
        console.warn(`[SubscriptionFCM] Push send skipped (${eventKey}):`, fcmErr.message || fcmErr);
      }
    }

    return true;
  } catch (error) {
    console.error(`[SubscriptionNotification] Failed (${eventKey}):`, error.message || error);
    return false;
  }
}

async function notifyTrialActivated(user, subscription) {
  const endStr = subscription.trialEndAt
    ? moment(subscription.trialEndAt).format("DD MMM YYYY, hh:mm A")
    : "in 2 days";
  return sendSubscriptionNotification({
    user,
    subscription,
    eventKey: "trial_activated",
    title: "2-Day Free Trial Activated!",
    message: `Enjoy your ${subscription.planName} free trial until ${endStr}. Auto-billing starts after your trial unless cancelled.`,
    data: { action: "manage_subscription" },
  });
}

async function notifyTrialEndingSoon(user, subscription) {
  const endStr = subscription.trialEndAt
    ? moment(subscription.trialEndAt).format("DD MMM YYYY, hh:mm A")
    : "soon";
  return sendSubscriptionNotification({
    user,
    subscription,
    eventKey: "trial_ending_soon",
    title: "Your Free Trial Ends Soon",
    message: `Your 2-day free trial for ${subscription.planName} ends on ${endStr}. ${subscription.currency} ${subscription.amount} will be charged automatically unless cancelled.`,
    data: { action: "manage_subscription" },
  });
}

async function notifyFirstPaymentSuccess(user, subscription, paymentId) {
  return sendSubscriptionNotification({
    user,
    subscription,
    eventKey: "first_payment_success",
    title: "Premium Subscription Active",
    message: `Payment of ${subscription.currency} ${subscription.amount} succeeded for ${subscription.planName}. Your premium access is active!`,
    data: { paymentId: paymentId || "", action: "manage_subscription" },
  });
}

async function notifyRecurringPaymentSuccess(user, subscription, paymentId) {
  const key = paymentId ? `recurring_payment:${paymentId}` : `recurring_payment:${subscription.paidCount}`;
  return sendSubscriptionNotification({
    user,
    subscription,
    eventKey: key,
    title: "Subscription Renewed",
    message: `Your ${subscription.planName} subscription renewed for ${subscription.currency} ${subscription.amount}.`,
    data: { paymentId: paymentId || "", action: "manage_subscription" },
  });
}

async function notifyPaymentFailed(user, subscription, paymentId, reason) {
  const key = paymentId
    ? `payment_failed:${paymentId}`
    : `payment_failed:${subscription.status}:${subscription.paidCount}`;
  return sendSubscriptionNotification({
    user,
    subscription,
    eventKey: key,
    title: "Subscription Payment Failed",
    message:
      reason ||
      `We couldn't process your ${subscription.planName} payment. Please update or retry your payment method to keep premium access.`,
    data: { paymentId: paymentId || "", action: "retry_payment" },
  });
}

async function notifySubscriptionCancelled(user, subscription) {
  const endDate = subscription.currentPeriodEnd || subscription.trialEndAt;
  const endStr = endDate ? moment(endDate).format("DD MMM YYYY") : null;
  const hasRemainingAccess = endDate && new Date(endDate) > new Date() && !subscription.cancelledDuringTrial;

  const message = hasRemainingAccess
    ? `Auto-renewal disabled for ${subscription.planName}. You retain premium access until ${endStr}.`
    : subscription.cancelledDuringTrial && endDate && new Date(endDate) > new Date() && !process.env.TRIAL_CANCEL_REVOKE_IMMEDIATELY
    ? `Your free trial has been cancelled and you will not be charged. Trial access ends on ${endStr}.`
    : `Your ${subscription.planName} subscription has been cancelled. No future charges will be made.`;

  return sendSubscriptionNotification({
    user,
    subscription,
    eventKey: "cancelled",
    title: "Subscription Cancelled",
    message,
    data: { action: "manage_subscription" },
  });
}

async function notifySubscriptionExpired(user, subscription) {
  return sendSubscriptionNotification({
    user,
    subscription,
    eventKey: "expired",
    title: "Premium Subscription Expired",
    message: `Your ${subscription.planName} access has ended. Subscribe again anytime to restore ad-free streaming and premium benefits.`,
    data: { action: "premium_plans" },
  });
}

module.exports = {
  sendSubscriptionNotification,
  notifyTrialActivated,
  notifyTrialEndingSoon,
  notifyFirstPaymentSuccess,
  notifyRecurringPaymentSuccess,
  notifyPaymentFailed,
  notifySubscriptionCancelled,
  notifySubscriptionExpired,
};
