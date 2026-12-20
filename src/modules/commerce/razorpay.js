import crypto from 'node:crypto';
import Razorpay from 'razorpay';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';

let client;

function getClient() {
  if (!env.razorpayKeyId || !env.razorpayKeySecret)
    throw new AppError('Razorpay credentials are not configured', 500);
  client ??= new Razorpay({ key_id: env.razorpayKeyId, key_secret: env.razorpayKeySecret });
  return client;
}

export async function createRazorpayOrder({ amount, currency, receipt }) {
  try {
    return await getClient().orders.create({ amount, currency, receipt });
  } catch (error) {
    const statusCode = error?.statusCode === 401 || error?.statusCode === 400 ? error.statusCode : 500;
    throw new AppError(statusCode === 401 ? 'Razorpay authentication failed' : 'Unable to create Razorpay order', statusCode, {
      provider: error?.error?.description ?? error?.message,
    });
  }
}

export function verifyRazorpaySignature({ orderId, paymentId, signature }) {
  const expected = crypto
    .createHmac('sha256', env.razorpayKeySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const receivedBuffer = Buffer.from(signature, 'utf8');
  return expectedBuffer.length === receivedBuffer.length && crypto.timingSafeEqual(expectedBuffer, receivedBuffer);
}
