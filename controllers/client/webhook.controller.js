const crypto = require("crypto");
const Subscription = require("../../models/subscription.model");
const SubscriptionPayment = require("../../models/subscriptionPayment.model");
const PremiumPlanHistory = require("../../models/premiumPlanHistory.model");
const ProcessedWebhookEvent = require("../../models/processedWebhookEvent.model");
const User = require("../../models/user.model");
const {
  verifyWebhookSignature,
  getGracePeriodHours,
  computeNextBillingPeriod,
} = require("../../util/razorpaySubscriptionService");
const {
  applyRazorpayStateToSubscription,
  syncUserFromSubscription,
} = require("../../util/premiumAccess");
const {
  notifyTrialActivated,
  notifyFirstPaymentSuccess,
  notifyRecurringPaymentSuccess,
  notifyPaymentFailed,
  notifySubscriptionCancelled,
  notifySubscriptionExpired,
} = require("../../util/subscriptionNotificationService");

// Reuse legacy one-time order fulfillment if one-time order webhooks arrive on /api/webhooks/razorpay
const RazorpayOrder = require("../../models/razorpayOrder.model");
const paymentController = require("./payment.controller");

function toDateFromUnix(sec) {
  return typeof sec === "number" && sec > 0 ? new Date(sec * 1000) : null;
}

/**
 * POST /api/webhooks/razorpay
 * Idempotent, signature-verified Razorpay webhook handler for Subscriptions & Payments.
 */
exports.handleRazorpayWebhook = async (req, res) => {
  let eventRecord = null;

  try {
    const signature = req.headers["x-razorpay-signature"];
    const rawBody = req.rawBody;

    if (!rawBody || !signature) {
      return res.status(400).json({
        status: false,
        message: "Missing webhook raw body or signature header.",
      });
    }

    const isValid = verifyWebhookSignature({ rawBody, signature });
    if (!isValid) {
      return res.status(401).json({
        status: false,
        message: "Invalid Razorpay webhook signature.",
      });
    }

    const body = req.body || {};
    const eventType = body.event || "unknown";
    const payload = body.payload || {};
    const subEntity = payload.subscription?.entity || null;
    const payEntity = payload.payment?.entity || null;
    const invoiceEntity = payload.invoice?.entity || null;

    const razorpaySubscriptionId =
      subEntity?.id || payEntity?.subscription_id || invoiceEntity?.subscription_id || null;
    const razorpayPaymentId = payEntity?.id || invoiceEntity?.payment_id || null;

    const eventId =
      req.headers["x-razorpay-event-id"] ||
      crypto.createHash("sha256").update(rawBody).digest("hex");

    // Idempotency claim: reject duplicates cleanly with 200 OK
    try {
      eventRecord = await ProcessedWebhookEvent.create({
        eventId,
        eventType,
        razorpaySubscriptionId,
        razorpayPaymentId,
        status: "processing",
      });
    } catch (dupErr) {
      if (dupErr && dupErr.code === 11000) {
        return res.status(200).json({
          status: true,
          duplicate: true,
          message: "Webhook event already processed.",
        });
      }
      throw dupErr;
    }

    // Handle one-time order events if routed to this endpoint
    if ((eventType === "order.paid" || eventType === "payment.captured") && !razorpaySubscriptionId) {
      const orderId = payload?.order?.entity?.id || payEntity?.order_id;
      if (orderId) {
        const order = await RazorpayOrder.findOne({ orderId });
        if (order && order.status !== "fulfilled" && typeof paymentController.fulfillOrder === "function") {
          await paymentController.fulfillOrder(order, razorpayPaymentId, null);
        }
      }
      eventRecord.status = "processed";
      eventRecord.processedAt = new Date();
      await eventRecord.save();
      return res.status(200).json({ status: true });
    }

    if (!razorpaySubscriptionId) {
      eventRecord.status = "ignored";
      eventRecord.processedAt = new Date();
      await eventRecord.save();
      return res.status(200).json({ status: true, ignored: true });
    }

    const subscription = await Subscription.findOne({ razorpaySubscriptionId });
    if (!subscription) {
      eventRecord.status = "ignored";
      eventRecord.errorMessage = "Subscription not found in database";
      eventRecord.processedAt = new Date();
      await eventRecord.save();
      return res.status(200).json({ status: true, ignored: true });
    }

    const user = await User.findById(subscription.userId);
    if (!user) {
      eventRecord.status = "ignored";
      eventRecord.errorMessage = "User not found";
      eventRecord.processedAt = new Date();
      await eventRecord.save();
      return res.status(200).json({ status: true, ignored: true });
    }

    const now = new Date();
    const nowSec = Math.floor(now.getTime() / 1000);
    const eventTime = body.created_at ? new Date(body.created_at * 1000) : now;

    if (subEntity) {
      if (subEntity.short_url) subscription.shortUrl = subEntity.short_url;
      if (subEntity.customer_id) subscription.razorpayCustomerId = subEntity.customer_id;
      if (subEntity.payment_method) subscription.paymentMethod = subEntity.payment_method;
    }

    if (eventType === "subscription.authenticated") {
      // Do not downgrade an already active/cancelled/expired/completed subscription if webhooks arrive out of order
      if (["created", "authenticated", "trialing"].includes(subscription.status)) {
        const startAt = toDateFromUnix(subEntity?.start_at);
        if (startAt && subEntity.start_at > nowSec) {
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
        subscription.autoRenew = true;

        if (razorpayPaymentId) {
          subscription.lastPaymentId = razorpayPaymentId;
          subscription.lastPaymentStatus = "authorized";
          await SubscriptionPayment.findOneAndUpdate(
            { razorpayPaymentId },
            {
              $setOnInsert: {
                userId: user._id,
                subscriptionId: subscription._id,
                razorpaySubscriptionId,
                razorpayPaymentId,
                amount: payEntity?.amount ? payEntity.amount / 100 : 0,
                currency: (payEntity?.currency || subscription.currency).toUpperCase(),
                status: "authorized",
                billingCycleNumber: 0,
                paymentMethod: payEntity?.method || subscription.paymentMethod || null,
                isTrialAuth: true,
                paidAt: eventTime,
              },
            },
            { upsert: true }
          );
        }

        subscription.lastWebhookEventAt = eventTime;
        await subscription.save();
        await syncUserFromSubscription(user, subscription, now);
        if (subscription.status === "trialing") {
          await notifyTrialActivated(user, subscription);
        }
      }
    } else if (eventType === "subscription.activated") {
      if (!["cancelled", "expired", "completed"].includes(subscription.status)) {
        applyRazorpayStateToSubscription(subscription, subEntity, now);
        subscription.status = "active";
        subscription.gracePeriodEndsAt = null;
        subscription.lastFailureReason = null;
        if (!subscription.currentPeriodStart || !subscription.currentPeriodEnd) {
          const { start, end } = computeNextBillingPeriod(subscription.billingCycle, now);
          subscription.currentPeriodStart = start;
          subscription.currentPeriodEnd = end;
          subscription.nextBillingAt = end;
        }
        subscription.lastWebhookEventAt = eventTime;
        await subscription.save();
        await syncUserFromSubscription(user, subscription, now);
      }
    } else if (eventType === "subscription.charged") {
      const paidAmount = payEntity?.amount ? payEntity.amount / 100 : subscription.amount;
      const isNewPayment = razorpayPaymentId
        ? !(await SubscriptionPayment.exists({ razorpayPaymentId }))
        : true;

      if (isNewPayment) {
        subscription.paidCount =
          typeof subEntity?.paid_count === "number"
            ? Math.max(subscription.paidCount || 0, subEntity.paid_count)
            : (subscription.paidCount || 0) + 1;

        await SubscriptionPayment.create({
          userId: user._id,
          subscriptionId: subscription._id,
          razorpaySubscriptionId,
          razorpayPaymentId: razorpayPaymentId || `inv_${invoiceEntity?.id || Date.now()}`,
          razorpayInvoiceId: invoiceEntity?.id || payEntity?.invoice_id || null,
          razorpayOrderId: payEntity?.order_id || null,
          amount: paidAmount,
          currency: (payEntity?.currency || subscription.currency).toUpperCase(),
          status: "captured",
          billingCycleNumber: subscription.paidCount,
          paymentMethod: payEntity?.method || subEntity?.payment_method || subscription.paymentMethod,
          isTrialAuth: false,
          paidAt: toDateFromUnix(payEntity?.created_at) || eventTime,
        });

        await PremiumPlanHistory.create({
          userId: user._id,
          premiumPlanId: subscription.premiumPlanId,
          paymentGateway: "razorPay",
          date: now.toISOString(),
        });
      }

      if (subEntity) {
        applyRazorpayStateToSubscription(subscription, subEntity, now);
      } else {
        const { start, end } = computeNextBillingPeriod(subscription.billingCycle, now);
        subscription.currentPeriodStart = start;
        subscription.currentPeriodEnd = end;
        subscription.nextBillingAt = subscription.cancelAtCycleEnd ? null : end;
      }

      if (!subscription.cancelAtCycleEnd && subscription.status !== "cancelled") {
        subscription.status = "active";
        subscription.autoRenew = true;
      }

      subscription.lastPaymentId = razorpayPaymentId || subscription.lastPaymentId;
      subscription.lastPaymentStatus = "captured";
      subscription.lastFailureReason = null;
      subscription.gracePeriodEndsAt = null;
      subscription.lastWebhookEventAt = eventTime;

      await subscription.save();
      await syncUserFromSubscription(user, subscription, now);

      if (subscription.paidCount <= 1) {
        await notifyFirstPaymentSuccess(user, subscription, razorpayPaymentId);
      } else {
        await notifyRecurringPaymentSuccess(user, subscription, razorpayPaymentId);
      }
    } else if (eventType === "subscription.pending") {
      if (!["cancelled", "expired", "completed", "halted"].includes(subscription.status)) {
        subscription.status = "pending";
        subscription.lastPaymentStatus = "failed";
        const graceHours = getGracePeriodHours();
        if (!subscription.gracePeriodEndsAt) {
          subscription.gracePeriodEndsAt =
            graceHours > 0 ? new Date(now.getTime() + graceHours * 60 * 60 * 1000) : now;
        }
        subscription.lastFailureReason =
          payEntity?.error_description ||
          payEntity?.error_reason ||
          "Automatic recurring payment is pending retry.";
        subscription.lastWebhookEventAt = eventTime;
        await subscription.save();
        await syncUserFromSubscription(user, subscription, now);
        await notifyPaymentFailed(user, subscription, razorpayPaymentId, subscription.lastFailureReason);
      }
    } else if (eventType === "subscription.halted") {
      subscription.status = "halted";
      subscription.gracePeriodEndsAt = null;
      subscription.nextBillingAt = null;
      subscription.lastPaymentStatus = "failed";
      subscription.lastFailureReason =
        payEntity?.error_description ||
        payEntity?.error_reason ||
        "Subscription halted after repeated payment failures.";
      subscription.lastWebhookEventAt = eventTime;
      await subscription.save();
      await syncUserFromSubscription(user, subscription, now);
      await notifyPaymentFailed(user, subscription, razorpayPaymentId, subscription.lastFailureReason);
    } else if (eventType === "subscription.cancelled") {
      const wasTrial =
        ["trialing", "authenticated", "created"].includes(subscription.status) &&
        (subscription.paidCount || 0) === 0;

      if (subEntity) {
        const endDate = toDateFromUnix(subEntity.current_end);
        if (endDate && !wasTrial) {
          subscription.currentPeriodEnd = endDate;
        }
      }

      subscription.status = "cancelled";
      subscription.autoRenew = false;
      subscription.nextBillingAt = null;
      subscription.cancelledAt = subscription.cancelledAt || eventTime;
      if (wasTrial && !subscription.cancelledDuringTrial) {
        subscription.cancelledDuringTrial = true;
      }
      subscription.lastWebhookEventAt = eventTime;

      await subscription.save();
      await syncUserFromSubscription(user, subscription, now);
      await notifySubscriptionCancelled(user, subscription);
    } else if (eventType === "subscription.completed" || eventType === "subscription.expired") {
      subscription.status = eventType === "subscription.completed" ? "completed" : "expired";
      subscription.autoRenew = false;
      subscription.nextBillingAt = null;
      subscription.lastWebhookEventAt = eventTime;
      await subscription.save();
      await syncUserFromSubscription(user, subscription, now);
      await notifySubscriptionExpired(user, subscription);
    } else if (eventType === "payment.failed" && payEntity) {
      const failureReason =
        payEntity.error_description || payEntity.error_reason || "Payment authorization or charge failed.";

      if (razorpayPaymentId) {
        await SubscriptionPayment.findOneAndUpdate(
          { razorpayPaymentId },
          {
            $setOnInsert: {
              userId: user._id,
              subscriptionId: subscription._id,
              razorpaySubscriptionId,
              razorpayPaymentId,
              razorpayInvoiceId: payEntity.invoice_id || null,
              razorpayOrderId: payEntity.order_id || null,
              amount: payEntity.amount ? payEntity.amount / 100 : subscription.amount,
              currency: (payEntity.currency || subscription.currency).toUpperCase(),
              status: "failed",
              billingCycleNumber: (subscription.paidCount || 0) + 1,
              paymentMethod: payEntity.method || null,
              failureReason,
              isTrialAuth: false,
              paidAt: toDateFromUnix(payEntity.created_at) || eventTime,
            },
          },
          { upsert: true }
        );
      }

      subscription.lastPaymentId = razorpayPaymentId || subscription.lastPaymentId;
      subscription.lastPaymentStatus = "failed";
      subscription.lastFailureReason = failureReason;
      subscription.lastWebhookEventAt = eventTime;
      await subscription.save();
      await notifyPaymentFailed(user, subscription, razorpayPaymentId, failureReason);
    }

    eventRecord.status = "processed";
    eventRecord.processedAt = new Date();
    await eventRecord.save();

    return res.status(200).json({ status: true, event: eventType });
  } catch (error) {
    console.error("handleRazorpayWebhook error:", error);
    if (eventRecord) {
      try {
        eventRecord.status = "failed";
        eventRecord.errorMessage = error.message || "Webhook error";
        await eventRecord.save();
      } catch (_) {}
    }
    return res.status(500).json({
      status: false,
      message: error.message || "Internal Server Error",
    });
  }
};
