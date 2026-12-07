// Shared HTTP helpers: typed errors, input parsing and logging.

export class AppError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

// fields: { fieldName: 'message' } so the client can show field-specific errors.
// A5 section 4.2: validation failures (and ER1 registration, ER6) answer 422.
export const badRequest = (message, fields) => new AppError(422, 'validation_error', message, fields ? { fields } : {});
export const unauthorized = (message = 'Please sign in.') => new AppError(401, 'unauthorized', message);
export const forbidden = (message = 'You do not have permission to do that.') => new AppError(403, 'forbidden', message);
export const notFound = (message = 'Not found.') => new AppError(404, 'not_found', message);
export const conflict = (code, message, extra) => new AppError(409, code, message, extra);

// AWS-INTEGRATION [8: Amazon CloudWatch Logs]
// Logs are single-line JSON on stdout. On ECS (awslogs driver), Elastic
// Beanstalk and App Runner, stdout is shipped to CloudWatch Logs with no code
// change; the JSON shape makes it searchable with Logs Insights.
export function log(level, msg, fields = {}) {
  if (process.env.LOG_SILENT === 'true') return;
  console.log(JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields }));
}

export function toId(value, name = 'id') {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw badRequest(`${name} must be a positive integer.`, { [name]: 'Must be a positive integer.' });
  return n;
}

export function cleanString(value, { max = 500 } = {}) {
  if (value == null) return '';
  return String(value).trim().slice(0, max);
}

// limit/offset pagination for the secondary list endpoints.
export function pageParams(q, { defaultLimit = 20, maxLimit = 50 } = {}) {
  let limit = Number(q.limit ?? defaultLimit);
  let offset = Number(q.offset ?? 0);
  if (!Number.isInteger(limit) || limit < 1) limit = defaultLimit;
  if (!Number.isInteger(offset) || offset < 0) offset = 0;
  return { limit: Math.min(limit, maxLimit), offset };
}

export function errorHandler(err, req, res, _next) {
  if (err instanceof AppError) {
    if (err.status === 403 || err.status === 404) {
      // ER5: refused requests are logged with who asked for what.
      log('warn', 'request refused', { status: err.status, path: req.path, method: req.method, user: req.user?.id ?? null });
    }
    return res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.extra } });
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: { code: 'too_large', message: 'The request body is too large.' } });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'validation_error', message: 'The request body is not valid JSON.' } });
  }
  // ER9: deadlock / serialisation failure. The transaction was rolled back.
  if (err?.code === '40P01' || err?.code === '40001') {
    log('warn', 'transaction aborted by database', { code: err.code, path: req.path });
    return res.status(503).json({ error: { code: 'retry', message: 'The library system was busy. Nothing was changed; please try again.' } });
  }
  // A database constraint caught a race the application checks did not.
  if (err?.code === '23505' || err?.code === '23P01') {
    log('warn', 'constraint rejected write', { constraint: err.constraint, path: req.path });
    return res.status(409).json({ error: { code: 'conflict', message: 'That conflicts with a change made a moment ago. Refresh and try again.' } });
  }
  log('error', 'unhandled error', { path: req.path, method: req.method, err: err?.message, stack: err?.stack });
  res.status(500).json({ error: { code: 'server_error', message: 'Something went wrong. Nothing was changed; please try again.' } });
}
