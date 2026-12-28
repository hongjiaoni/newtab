// ===== Paddle Payment Integration =====

// Paddle environment config (set via window or fallback)
// Local aliases to avoid redeclaring config.js globals (PADDLE_ENVIRONMENT /
// PADDLE_CLIENT_TOKEN) — redeclaring them throws 'Identifier already declared'.
const paddleEnvironment = window.PADDLE_ENVIRONMENT || 'sandbox'; // 'sandbox' or 'production'
const paddleClientToken = window.PADDLE_CLIENT_TOKEN || '';

// Price IDs for different tiers and billing cycles (set in config.js or here)
const PADDLE_PRICES = {
  tier2_monthly: window.PADDLE_PRICE_TIER2_MONTHLY || '',
  tier2_yearly: window.PADDLE_PRICE_TIER2_YEARLY || '',
  tier3_monthly: window.PADDLE_PRICE_TIER3_MONTHLY || '',
  tier3_yearly: window.PADDLE_PRICE_TIER3_YEARLY || ''
};

let paddleInitialized = false;

let paddleLoad;
async function initializePaddle() {
  if (paddleInitialized) return;
  if (!window.Paddle) {
    paddleLoad ??= new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = document.querySelector('meta[name="paddle-sdk"]').content;
      script.onload = resolve;
      script.onerror = () => reject(new Error('Paddle SDK failed to load'));
      document.head.appendChild(script);
    }).finally(() => { paddleLoad = null; });
    await paddleLoad;
    if (paddleInitialized) return;
  }
  
  return new Promise((resolve, reject) => {
    if (typeof Paddle === 'undefined') {
      console.error('Paddle.js SDK not loaded');
      reject(new Error('Paddle SDK not loaded'));
      return;
    }

    try {
      // Paddle auto-loads ProfitWell (retention analytics), which strict CSPs
      // (extension MV3 and some local dev servers) block. It is unused here —
      // pre-stub it so the SDK skips loading the script entirely.
      if (typeof window.profitwell === 'undefined') {
        var pwStub = function () {};
        pwStub.isLoaded = true;
        window.profitwell = pwStub;
      }

      // Note: Paddle v2 derives the environment from the token prefix
      // (test_ / live_) — 'environment' is not a valid option.
      Paddle.Initialize({
        token: paddleClientToken,
        eventCallback: handlePaddleEvent
      });
      paddleInitialized = true;
      resolve();
    } catch (err) {
      console.error('Paddle initialization failed:', err);
      reject(err);
    }
  });
}

// Handle Paddle events (checkout completed, closed, etc.)
function handlePaddleEvent(event) {
  // Hide inline container when checkout is done
  function hideInlineContainer() {
    if (window.IS_EXTENSION) {
      const container = document.getElementById('paddle-checkout-container');
      if (container) container.classList.add('hidden');
    }
  }

  if (event.name === 'checkout.completed') {
    hideInlineContainer();
    const currentLocale = typeof i18n !== 'undefined' ? i18n.currentLocale : 'zh';
    if (window.showNotification) {
      window.showNotification(
        currentLocale === 'zh' ? '支付成功，正在激活会员...' : 'Payment successful. Activating membership...',
        'success'
      );
    }

    try {
      const url = new URL(window.location.href);
      url.searchParams.set('paddle_status', 'success');
      window.location.assign(url.toString());
      return;
    } catch (_err) {
      // fallthrough
    }

    // Refresh membership after webhook processes (give it time)
    setTimeout(() => {
      window.initializeMembership?.();
    }, 2000);

    setTimeout(() => {
      window.initializeMembership?.();
    }, 5000);

    // Close upgrade modal if open
    window.closeUpgradeModal?.();
  }

  if (event.name === 'checkout.closed') {
    hideInlineContainer();
  }
}

// Open Paddle Checkout
async function createCheckoutSession(tier = 2, billingCycle = 'monthly') {
  if (!window.authState || !window.authState.isLoggedIn || !window.authState.user) {
    throw new Error('Not logged in');
  }

  // Get price ID based on tier and billing cycle
  let priceId = '';
  if (tier === 2 && billingCycle === 'monthly') priceId = PADDLE_PRICES.tier2_monthly;
  if (tier === 2 && billingCycle === 'yearly') priceId = PADDLE_PRICES.tier2_yearly;
  if (tier === 3 && billingCycle === 'monthly') priceId = PADDLE_PRICES.tier3_monthly;
  if (tier === 3 && billingCycle === 'yearly') priceId = PADDLE_PRICES.tier3_yearly;

  if (!priceId) {
    throw new Error('Price ID not configured for this tier/billing cycle');
  }

  // Initialize Paddle if not already
  await initializePaddle();

  const userId = window.authState.user.id;
  const userEmail = window.authState.user.email || '';

  const successUrl = (() => {
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('paddle_status', 'success');
      url.searchParams.set('paddle_tier', String(tier));
      return url.toString();
    } catch (_err) {
      return window.location.origin + '/?paddle_status=success';
    }
  })();

  const cancelUrl = (() => {
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('paddle_status', 'cancel');
      url.searchParams.set('paddle_tier', String(tier));
      return url.toString();
    } catch (_err) {
      return window.location.origin + '/?paddle_status=cancel';
    }
  })();

  // Open Paddle Checkout overlay
  try {
    // In extension mode, show the inline container before opening
    if (window.IS_EXTENSION) {
      const container = document.getElementById('paddle-checkout-container');
      if (container) container.classList.remove('hidden');
    }

    Paddle.Checkout.open({
      items: [{ priceId: priceId, quantity: 1 }],
      customer: {
        email: userEmail
      },
      customData: {
        user_id: userId,
        tier: String(tier),
        billing_cycle: billingCycle
      },
      settings: {
        displayMode: window.IS_EXTENSION ? 'inline' : 'overlay',
        theme: 'light',
        locale: (typeof i18n !== 'undefined' && i18n.currentLocale === 'zh') ? 'zh' : 'en',
        allowLogout: false,
        successUrl,
        cancelUrl,
        ...(window.IS_EXTENSION ? {
          frameTarget: 'paddle-inline-root',
          frameStyle: 'width: 100%; min-height: 450px; background: transparent; border: none;'
        } : {})
      }
    });
  } catch (err) {
    console.error('Failed to open Paddle checkout:', err);
    throw err;
  }
}

// Handle return from Paddle (if using redirect mode instead of overlay)
function handlePaddleReturn() {
  try {
    const url = new URL(window.location.href);
    const status = url.searchParams.get('paddle_status');
    if (!status) return;

    if (status === 'success') {
      const currentLocale = typeof i18n !== 'undefined' ? i18n.currentLocale : 'zh';
      if (window.showNotification) {
        window.showNotification(
          currentLocale === 'zh' ? '支付成功，正在激活会员...' : 'Payment successful. Activating membership...',
          'success'
        );
      }

      try {
        window.closeUpgradeModal?.();
      } catch (_err) {
        console.warn('Failed to close upgrade modal:', _err);
      }

      setTimeout(() => {
        window.initializeMembership?.();
      }, 2000);

      setTimeout(() => {
        window.initializeMembership?.();
      }, 5000);
    }

    // Clean URL
    url.searchParams.delete('paddle_status');
    url.searchParams.delete('paddle_tier');
    url.searchParams.delete('transaction_id');
    window.history.replaceState({}, document.title, url.toString());
  } catch (_err) {
    // no-op
  }
}

// Export
window.createCheckoutSession = createCheckoutSession;
window.initializePaddle = initializePaddle;

document.addEventListener('DOMContentLoaded', () => {
  handlePaddleReturn();
});
