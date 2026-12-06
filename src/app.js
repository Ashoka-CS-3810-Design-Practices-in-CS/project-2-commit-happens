// Builds the Express application: security headers, sessions, API, static client.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { config } from './config.js';
import { authenticate } from './auth.js';
import { query } from './db.js';
import { AppError, errorHandler, forbidden } from './http.js';
import { api, internal } from './routes.js';
import { storage } from './aws/storage.js';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createApp() {
  const app = express();
  app.disable('x-powered-by');

  // AWS-INTEGRATION [7: compute behind an Application Load Balancer]
  // The ALB terminates HTTPS (ACM certificate) and forwards plain HTTP to the
  // container. Trusting one proxy hop makes req.ip / req.protocol reflect the
  // real client. Configure the ALB listener on port 80 to redirect to 443.
  if (config.env === 'production') app.set('trust proxy', 1);

  app.use((_req, res, next) => {
    // AWS-INTEGRATION [3: S3] / [4: CloudFront]: covers are loaded from the CDN
    // domain and uploaded straight to the bucket, so both origins are allowed here.
    const media = config.storageDriver === 's3'
      ? ` https://${config.aws.cloudfrontDomain}`
      : '';
    const upload = config.storageDriver === 's3'
      ? ` https://${config.aws.s3Bucket}.s3.${config.aws.region}.amazonaws.com`
      : '';
    res.setHeader('Content-Security-Policy', `default-src 'self'; img-src 'self' data:${media}; connect-src 'self'${upload}; frame-ancestors 'none'`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    if (config.env === 'production') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    next();
  });

  // AWS-INTEGRATION [7]: target-group health check path for the load balancer.
  app.get('/healthz', async (_req, res) => {
    await query('SELECT 1');
    res.json({ ok: true });
  });

  if (config.storageDriver === 'local') mountLocalStorage(app);

  app.use(express.json({ limit: '100kb' }));
  app.use(authenticate);

  // CSRF: browsers cannot attach a custom header to a cross-site request
  // without a CORS preflight, which this server never grants.
  app.use('/api', (req, _res, next) => {
    if (!['GET', 'HEAD'].includes(req.method) && !req.headers['x-requested-with']) {
      throw forbidden('Missing X-Requested-With header.');
    }
    next();
  });
  app.use('/api', (_req, res, next) => {
    // Responses depend on who is asking; never let a shared cache keep them (Q8).
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use('/api', api);
  app.use('/internal', internal);

  // The single-page client. It only displays data and collects input.
  app.use(express.static(publicDir, { index: 'index.html' }));
  app.get(/^\/(?!api\/|internal\/|media\/|local-storage\/).*/, (_req, res) => res.sendFile(path.join(publicDir, 'index.html')));

  app.use(errorHandler);
  return app;
}

// LOCAL DEVELOPMENT ONLY: stands in for S3 (upload target) and CloudFront
// (public reads). Neither route exists when STORAGE_DRIVER=s3.
function mountLocalStorage(app) {
  const store = storage();

  app.put('/local-storage/upload', express.raw({ type: () => true, limit: config.coverMaxBytes + 1024 }), async (req, res) => {
    const { key, exp, sig } = req.query;
    if (!store.verifyUpload(String(key || ''), String(exp || ''), sig)) throw forbidden('The upload link is invalid or has expired.');
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new AppError(400, 'validation_error', 'The upload was empty.');
    await store.put(String(key), req.body);
    res.status(200).end();
  });

  // Only confirmed covers are public; pending/ is never served.
  fs.mkdir(store.coversDir(), { recursive: true }).catch(() => {});
  app.use('/media/covers', express.static(store.coversDir(), { immutable: true, maxAge: '365d', fallthrough: false }));
}
