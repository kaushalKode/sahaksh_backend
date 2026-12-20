# Razorpay Standard Web Checkout

This repository is backend-only; no React, Next.js, Vite, or CRA frontend was detected. The API integration is available under the existing `/api/v1` prefix.

Set `PAYMENT_PROVIDER=RAZORPAY` and restart the API. The existing authenticated order endpoints remain responsible for creating the local order:

1. Create a local order with `POST /api/v1/orders` (or `/api/v1/orders/tickets`).
2. Add the Razorpay script and button to the frontend:

```html
<script src="https://checkout.razorpay.com/v1/checkout.js"></script>
<button id="pay-button" type="button">Pay now</button>
<p id="payment-message" role="status"></p>
<script>
  const apiBase = 'http://localhost:3000/api/v1';
  const localOrderId = 'YOUR_LOCAL_ORDER_ID';
  const authToken = 'YOUR_JWT';
  const message = document.getElementById('payment-message');

  document.getElementById('pay-button').addEventListener('click', async () => {
    const button = document.getElementById('pay-button');
    button.disabled = true;
    message.textContent = 'Starting payment…';
    try {
      const createResponse = await fetch(`${apiBase}/payments/razorpay/create-order`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: localOrderId }),
      });
      const checkoutOrder = await createResponse.json();
      if (!createResponse.ok) throw new Error(checkoutOrder.message || 'Unable to start payment');

      const checkout = new Razorpay({
        key: checkoutOrder.key_id,
        amount: checkoutOrder.amount,
        currency: checkoutOrder.currency,
        name: 'Sahaksh League',
        order_id: checkoutOrder.order_id,
        handler: async (response) => {
          const verifyResponse = await fetch(`${apiBase}/payments/razorpay/verify-payment`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ orderId: localOrderId, ...response }),
          });
          const result = await verifyResponse.json();
          if (!verifyResponse.ok || !result.verified) throw new Error(result.message || 'Payment verification failed');
          message.textContent = 'Payment successful.';
        },
        modal: { ondismiss: () => { message.textContent = 'Payment cancelled.'; } },
      });
      checkout.on('payment.failed', (event) => {
        message.textContent = event.error?.description || 'Payment failed. Please try again.';
      });
      checkout.open();
    } catch (error) {
      message.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
</script>
```

Only `key_id` is returned to the browser. Never expose `RAZORPAY_KEY_SECRET`; the server verifies `HMAC-SHA256(razorpay_order_id + "|" + razorpay_payment_id, RAZORPAY_KEY_SECRET)` before capturing the local payment.

For production, replace the sample API base URL and token handling with the frontend’s configured API client. Test with Razorpay test-mode credentials and test cards/UPI from Razorpay’s test documentation.
