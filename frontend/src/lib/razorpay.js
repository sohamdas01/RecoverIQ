// Razorpay Checkout (test mode) in the browser.
// The order, amount and public key id always come from our backend; the browser never decides
// what is charged, and never sees the key secret. A Checkout "success" is not proof of payment:
// the backend confirms payments only from Razorpay's signed webhook.

const CHECKOUT_SRC = 'https://checkout.razorpay.com/v1/checkout.js';
let loading = null;

export function loadRazorpayCheckout() {
  if (typeof window === 'undefined') return Promise.reject(new Error('Checkout needs a browser'));
  if (window.Razorpay) return Promise.resolve(window.Razorpay);
  if (!loading) {
    loading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = CHECKOUT_SRC;
      script.async = true;
      script.onload = () => (window.Razorpay ? resolve(window.Razorpay) : reject(new Error('Razorpay Checkout did not load')));
      script.onerror = () => {
        loading = null;
        reject(new Error('Could not load Razorpay Checkout. Check your connection and try again.'));
      };
      document.body.appendChild(script);
    });
  }
  return loading;
}

/**
 * Opens Checkout for a backend-created order.
 * Resolves with { status: 'success', response } | { status: 'failed', error } | { status: 'dismissed' }.
 */
export async function openRazorpayCheckout(order, { themeColor = '#c9f26b' } = {}) {
  const Razorpay = await loadRazorpayCheckout();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    const rzp = new Razorpay({
      key: order.keyId,
      order_id: order.orderId,
      amount: order.amount,
      currency: order.currency,
      name: order.name,
      description: order.description,
      prefill: order.prefill || {},
      theme: { color: themeColor },
      handler: (response) => finish({ status: 'success', response }),
      modal: { ondismiss: () => finish({ status: 'dismissed' }) },
    });
    rzp.on('payment.failed', (resp) => finish({ status: 'failed', error: resp?.error || {} }));
    rzp.open();
  });
}
