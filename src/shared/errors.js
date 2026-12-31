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
  if (error?.name === 'PrismaClientValidationError') {
    return res.status(422).json({ message: 'Validation failed', details: isProduction ? undefined : error.message });
  }
  if (error?.code === 11000 || error?.code === 'P2002') {
    const duplicateFields = Array.isArray(error.meta?.target)
      ? error.meta.target.join(' ').toLowerCase()
      : typeof error.meta?.target === 'string'
        ? error.meta.target.toLowerCase()
        : Object.keys(error.keyValue ?? {}).join(' ').toLowerCase();
    const message = duplicateFields.includes('username')
      ? 'Username is already taken'
      : duplicateFields.includes('email')
        ? 'Email is already registered'
        : duplicateFields.includes('phone')
          ? 'Phone number is already registered'
          : 'Duplicate record';
    return res.status(409).json({ message, details: isProduction ? undefined : (error.meta ?? error.keyValue) });
  }
  if (error?.code === 'P2025') {
    return res.status(404).json({ message: 'Record not found', details: isProduction ? undefined : error.meta });
  }
  if (error?.code === 'P2003' || error?.code === 'P2000') {
    return res.status(422).json({ message: 'Invalid data or reference', details: isProduction ? undefined : error.meta });
  }
  const status = error.statusCode ?? 500;
  if (status >= 500) console.error(error);
  return res.status(status).json({ message: status >= 500 && isProduction ? 'Internal server error' : error.message ?? 'Internal server error', details: isProduction ? undefined : error.details });
}
