export class AppError extends Error {
  constructor(message, statusCode = 500, details) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
  }
}

export function notFoundHandler(_req, _res, next) {
  next(new AppError('Route not found', 404));
}

export function errorHandler(error, _req, res, _next) {
  const isProduction = process.env.NODE_ENV === 'production';
  if (error?.name === 'ValidationError') {
    return res.status(422).json({ message: 'Validation failed', details: isProduction ? undefined : error.errors });
  }
  if (error?.code === 11000) {
    return res.status(409).json({ message: 'Duplicate record', details: isProduction ? undefined : error.keyValue });
  }
  const status = error.statusCode ?? 500;
  if (status >= 500) console.error(error);
  return res.status(status).json({ message: status >= 500 && isProduction ? 'Internal server error' : error.message ?? 'Internal server error', details: isProduction ? undefined : error.details });
}
