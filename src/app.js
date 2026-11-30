import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';
import { apiRouter } from './routes/index.js';
import { errorHandler, notFoundHandler } from './shared/errors.js';
import { env } from './config/env.js';

export const app = express();
app.set('trust proxy', 1);
app.use(helmet());
app.use(cors({ origin(origin, callback) { if (!origin || env.nodeEnv !== 'production' || env.allowedOrigins.includes(origin)) return callback(null, true); return callback(new Error('Origin not allowed by CORS')); } }));
app.use(express.json({ limit: '1mb' }));
app.use(morgan('dev'));
app.use('/api/v1', rateLimit({ windowMs: 15 * 60 * 1000, limit: 500, standardHeaders: 'draft-8', legacyHeaders: false }));
app.use('/api/v1', apiRouter);
app.use(notFoundHandler);
app.use(errorHandler);
