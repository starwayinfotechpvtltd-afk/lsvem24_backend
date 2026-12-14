const crypto = require("crypto");
const Razorpay = require("razorpay");

const TRIAL_DAYS_DEFAULT = 2;
const GRACE_PERIOD_HOURS_DEFAULT = 48;

function getRazorpayInstance() {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;

  if (!keyId || !keySecret) {
    throw new Error("Razorpay credentials not configured in environment variables (.env)");
  }

  return new Razorpay({
    key_id: keyId,
    key_secret: keySecret,
  });
}

function getTrialDays() {
  const parsed = parseInt(process.env.SUBSCRIPTION_TRIAL_DAYS ?? String(TRIAL_DAYS_DEFAULT), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : TRIAL_DAYS_DEFAULT;
}

function getGracePeriodHours() {
  const parsed = parseInt(
    process.env.SUBSCRIPTION_GRACE_PERIOD_HOURS ?? String(GRACE_PERIOD_HOURS_DEFAULT),
    10
  );
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : GRACE_PERIOD_HOURS_DEFAULT;
}

function isTrialCancelImmediatePolicy() {
  return String(process.env.TRIAL_CANCEL_REVOKE_IMMEDIATELY || "false").toLowerCase() === "true";
}

function computeNextBillingPeriod(billingCycle, fromDate = new Date()) {
  const start = new Date(fromDate);
  const end = new Date(start);
  if (billingCycle === "yearly") {
    end.setFullYear(end.getFullYear() + 1);
  } else {
    end.setMonth(end.getMonth() + 1);
  }
  return { start, end };
}

/**
 * Ensures a Razorpay Plan exists for the given PremiumPlan document and caches razorpayPlanId.
 */
async function ensureRazorpayPlan(premiumPlan) {
  const razorpay = getRazorpayInstance();
  const billingCycle = premiumPlan.billingCycle === "yearly" ? "yearly" : "monthly";
  const currency = (premiumPlan.currency || process.env.RAZORPAY_CURRENCY || "INR").toUpperCase();
  const amountInPaise = Math.round(Number(premiumPlan.amount) * 100);

  if (!amountInPaise || amountInPaise <= 0) {
    throw new Error("Premium plan amount must be greater than zero.");
  }

  if (premiumPlan.razorpayPlanId) {
    try {
      const existingPlan = await razorpay.plans.fetch(premiumPlan.razorpayPlanId);
      if (
        existingPlan &&
        existingPlan.id &&
        existingPlan.period === billingCycle &&
        Number(existingPlan.item?.amount) === amountInPaise &&
        (existingPlan.item?.currency || "").toUpperCase() === currency
      ) {
        return existingPlan.id;
      }
    } catch (err) {
      console.warn(
        `[Razorpay] Cached plan ${premiumPlan.razorpayPlanId} could not be fetched (${err.message || err}); creating a fresh Razorpay plan.`
      );
    }
  }

  const planDisplayName =
    premiumPlan.planName ||
    `LSVEM24 ${billingCycle === "yearly" ? "Yearly" : "Monthly"} Premium`;

  const createdPlan = await razorpay.plans.create({
    period: billingCycle,
    interval: 1,
    item: {
      name: planDisplayName,
      amount: amountInPaise,
      currency: currency,
      description: `LSVEM24 ${billingCycle} premium membership (${premiumPlan.productKey || premiumPlan._id})`,
    },
    notes: {
      premiumPlanId: premiumPlan._id.toString(),
      productKey: premiumPlan.productKey || "",
      billingCycle: billingCycle,
    },
  });

  premiumPlan.razorpayPlanId = createdPlan.id;
  await premiumPlan.save();

  return createdPlan.id;
}

/**
 * Creates a Razorpay Subscription with an optional 2-day free trial via start_at.
 */
async function createRazorpaySubscription({
  razorpayPlanId,
  billingCycle,
  trialDays,
  user,
  premiumPlan,
}) {
  const razorpay = getRazorpayInstance();
  const nowSec = Math.floor(Date.now() / 1000);
  const totalCount = billingCycle === "yearly" ? 10 : 120;

  const payload = {
    plan_id: razorpayPlanId,
    total_count: totalCount,
    quantity: 1,
    customer_notify: 1,
    expire_by: nowSec + 24 * 60 * 60, // 24 hours to complete checkout authorization
    notes: {
      userId: user._id.toString(),
      premiumPlanId: premiumPlan._id.toString(),
      productKey: premiumPlan.productKey || "",
      billingCycle: billingCycle,
      trialDays: String(trialDays),
    },
  };

  if (trialDays > 0) {
    payload.start_at = nowSec + trialDays * 24 * 60 * 60;
  }

  return await razorpay.subscriptions.create(payload);
}

async function fetchRazorpaySubscription(razorpaySubscriptionId) {
  const razorpay = getRazorpayInstance();
  return await razorpay.subscriptions.fetch(razorpaySubscriptionId);
}

async function cancelRazorpaySubscription(razorpaySubscriptionId, cancelAtCycleEnd = false) {
  const razorpay = getRazorpayInstance();
  return await razorpay.subscriptions.cancel(razorpaySubscriptionId, Boolean(cancelAtCycleEnd));
}

function safeTimingEqualHex(expectedHex, actualHex) {
  if (!expectedHex || !actualHex || typeof expectedHex !== "string" || typeof actualHex !== "string") {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  const actualBuf = Buffer.from(actualHex.trim(), "utf8");
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

/**
 * Verifies Razorpay Subscriptions Checkout response signature:
 * HMAC-SHA256(razorpay_payment_id + "|" + razorpay_subscription_id, RAZORPAY_KEY_SECRET)
 */
function verifySubscriptionCheckoutSignature({
  razorpayPaymentId,
  razorpaySubscriptionId,
  razorpaySignature,
}) {
  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!secret) {
    throw new Error("RAZORPAY_KEY_SECRET is not configured.");
  }
  if (!razorpayPaymentId || !razorpaySubscriptionId || !razorpaySignature) {
    return false;
  }
  const message = `${razorpayPaymentId}|${razorpaySubscriptionId}`;
  const expected = crypto.createHmac("sha256", secret).update(message).digest("hex");
  return safeTimingEqualHex(expected, razorpaySignature);
}

/**
 * Verifies Razorpay Webhook signature against the original raw request body.
 */
function verifyWebhookSignature({ rawBody, signature }) {
  const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!webhookSecret) {
    throw new Error("RAZORPAY_WEBHOOK_SECRET is not configured.");
  }
  if (!rawBody || !signature) {
    return false;
  }
  const expected = crypto.createHmac("sha256", webhookSecret).update(rawBody).digest("hex");
  return safeTimingEqualHex(expected, signature);
}

module.exports = {
  getRazorpayInstance,
  getTrialDays,
  getGracePeriodHours,
  isTrialCancelImmediatePolicy,
  computeNextBillingPeriod,
  ensureRazorpayPlan,
  createRazorpaySubscription,
  fetchRazorpaySubscription,
  cancelRazorpaySubscription,
  verifySubscriptionCheckoutSignature,
  verifyWebhookSignature,
};
