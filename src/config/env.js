import 'dotenv/config';

const required = ['DATABASE_URL', 'JWT_SECRET'];

export const env = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL,
  jwtSecret: process.env.JWT_SECRET,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? '7d',
  jwtIssuer: process.env.JWT_ISSUER ?? 'sahaksh-api',
  jwtAudience: process.env.JWT_AUDIENCE ?? 'sahaksh-client',
  paymentProvider: (process.env.PAYMENT_PROVIDER ?? 'MOCK').toUpperCase(),
  enableMockPayments: process.env.ENABLE_MOCK_PAYMENTS === 'true',
  razorpayKeyId: process.env.RAZORPAY_KEY_ID,
  razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET,
  allowedOrigins: (process.env.ALLOWED_ORIGINS ?? '').split(',').map((v) => v.trim()).filter(Boolean),
  smtp: {
    enabled: process.env.SMTP_ENABLED === 'true', host: process.env.SMTP_HOST ?? 'smtp.hostinger.com',
    port: Number(process.env.SMTP_PORT ?? 465), secure: process.env.SMTP_SECURE !== 'false',
    username: process.env.SMTP_USERNAME, password: process.env.SMTP_PASSWORD, from: process.env.SMTP_FROM ?? process.env.SMTP_USERNAME,
  },
  whatsapp: {
    provider: (process.env.WHATSAPP_PROVIDER ?? 'DISABLED').toUpperCase(), apiVersion: process.env.WHATSAPP_META_API_VERSION ?? 'v22.0',
    accessToken: process.env.WHATSAPP_META_ACCESS_TOKEN, phoneNumberId: process.env.WHATSAPP_META_PHONE_NUMBER_ID,
    accountSid: process.env.WHATSAPP_TWILIO_ACCOUNT_SID, authToken: process.env.WHATSAPP_TWILIO_AUTH_TOKEN,
    senderNumber: process.env.WHATSAPP_TWILIO_SENDER_NUMBER,
    get enabled() { return this.provider !== 'DISABLED'; },
  },
};

export function validateEnv() {
  const missing = required.filter((key) => !process.env[key]);
  if (missing.length && env.nodeEnv !== 'test') {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }
  if (env.nodeEnv === 'production' && env.jwtSecret.length < 32)
    throw new Error('JWT_SECRET must be at least 32 characters in production');
  if (env.paymentProvider === 'RAZORPAY' && (!env.razorpayKeyId || !env.razorpayKeySecret))
    throw new Error('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are required when PAYMENT_PROVIDER=RAZORPAY');
  if (env.smtp.enabled && (!env.smtp.username || !env.smtp.password || !env.smtp.from)) throw new Error('SMTP_USERNAME, SMTP_PASSWORD, and SMTP_FROM are required when SMTP_ENABLED=true');
  if (env.whatsapp.provider === 'META_CLOUD' && (!env.whatsapp.accessToken || !env.whatsapp.phoneNumberId)) throw new Error('Meta WhatsApp credentials are required for META_CLOUD');
  if (env.whatsapp.provider === 'TWILIO' && (!env.whatsapp.accountSid || !env.whatsapp.authToken || !env.whatsapp.senderNumber)) throw new Error('Twilio WhatsApp credentials are required for TWILIO');
}
