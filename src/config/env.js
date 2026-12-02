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
  allowedOrigins: (process.env.ALLOWED_ORIGINS ?? '').split(',').map((v) => v.trim()).filter(Boolean),
};

export function validateEnv() {
  const missing = required.filter((key) => !process.env[key]);
  if (missing.length && env.nodeEnv !== 'test') {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }
  if (env.nodeEnv === 'production' && env.jwtSecret.length < 32)
    throw new Error('JWT_SECRET must be at least 32 characters in production');
}
