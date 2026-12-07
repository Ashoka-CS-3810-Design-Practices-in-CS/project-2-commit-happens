// Object storage for cover images (Assignment 4, Q12).
//
// The rest of the application only uses the five functions exported at the
// bottom. Two drivers implement them:
//   local  files under ./var/storage, for development and tests
//   s3     Amazon S3 for the bytes, Amazon CloudFront for delivery
// STORAGE_DRIVER selects the driver; no other file knows which one is active.
//
// Key layout (identical in both drivers):
//   pending/<editionId>/<uuid>        a librarian's upload, not yet confirmed
//   covers/<editionId>/<uuid>.<ext>   the confirmed cover, referenced by a cover_image row (A5 S7)

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';

const UPLOAD_URL_SECONDS = 300;

// ---------------------------------------------------------------------------
// AWS-INTEGRATION [3: Amazon S3]  and  [4: Amazon CloudFront]
//
// What to create on AWS:
//   1. An S3 bucket (S3_BUCKET) with "Block all public access" ON. The bucket
//      stays private; nobody reads it directly.
//   2. A lifecycle rule that expires objects under the prefix pending/ after
//      1 day (deploy/s3-lifecycle.json). This removes uploads that were never
//      confirmed.
//   3. A CORS rule allowing PUT from the site's origin (deploy/s3-cors.json),
//      because the browser uploads straight to S3 with a presigned URL.
//   4. A CloudFront distribution (CLOUDFRONT_DOMAIN) whose origin is the bucket,
//      using Origin Access Control, with the bucket policy allowing that
//      distribution to s3:GetObject on covers/* only.
//
// IAM permissions needed by the task / instance role (deploy/iam-policy.json):
//   s3:PutObject, s3:GetObject, s3:DeleteObject on arn:aws:s3:::<bucket>/*
//
// Credentials come from the task role / instance profile automatically.
// ---------------------------------------------------------------------------
function s3Driver() {
  let clientPromise;
  const sdk = () => (clientPromise ??= (async () => {
    const s3 = await import('@aws-sdk/client-s3');
    const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
    return { s3, getSignedUrl, client: new s3.S3Client({ region: config.aws.region }) };
  })());
  const Bucket = () => config.aws.s3Bucket;

  return {
    // Short-lived presigned PUT: the browser sends the bytes to S3 directly,
    // so image data never passes through the application server.
    async createUploadUrl(key, contentType) {
      const { s3, getSignedUrl, client } = await sdk();
      const command = new s3.PutObjectCommand({ Bucket: Bucket(), Key: key, ContentType: contentType });
      const url = await getSignedUrl(client, command, { expiresIn: UPLOAD_URL_SECONDS });
      return { url, method: 'PUT', headers: { 'Content-Type': contentType } };
    },

    // Size plus the first bytes, so the server can verify what was really uploaded.
    async inspect(key) {
      const { s3, client } = await sdk();
      try {
        const out = await client.send(new s3.GetObjectCommand({ Bucket: Bucket(), Key: key, Range: 'bytes=0-15' }));
        const head = Buffer.from(await out.Body.transformToByteArray());
        const total = out.ContentRange ? Number(out.ContentRange.split('/')[1]) : out.ContentLength;
        return { size: total, head };
      } catch (err) {
        if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) return null;
        throw err;
      }
    },

    // Whole object (covers are at most 2 MB), for the SHA-256 kept in cover_image.
    async read(key) {
      const { s3, client } = await sdk();
      const out = await client.send(new s3.GetObjectCommand({ Bucket: Bucket(), Key: key }));
      return Buffer.from(await out.Body.transformToByteArray());
    },

    async copy(fromKey, toKey, contentType) {
      const { s3, client } = await sdk();
      await client.send(new s3.CopyObjectCommand({
        Bucket: Bucket(),
        CopySource: `${Bucket()}/${encodeURIComponent(fromKey).replaceAll('%2F', '/')}`,
        Key: toKey,
        ContentType: contentType,
        MetadataDirective: 'REPLACE',
        CacheControl: 'public, max-age=31536000, immutable',
      }));
    },

    async put(key, buffer, contentType) {
      const { s3, client } = await sdk();
      await client.send(new s3.PutObjectCommand({
        Bucket: Bucket(), Key: key, Body: buffer, ContentType: contentType,
        CacheControl: 'public, max-age=31536000, immutable',
      }));
    },

    async remove(key) {
      const { s3, client } = await sdk();
      await client.send(new s3.DeleteObjectCommand({ Bucket: Bucket(), Key: key }));
    },

    // AWS-INTEGRATION [4: Amazon CloudFront]
    // Readers fetch covers from the CDN, never from the bucket. Cover keys
    // contain a fresh uuid per upload, so objects can be cached forever.
    publicUrl(key) {
      return `https://${config.aws.cloudfrontDomain}/${key}`;
    },
  };
}

// ---------------------------------------------------------------------------
// Local driver. Mirrors the S3 behaviour closely enough that the upload flow
// (signed URL -> direct PUT -> confirm) is the same code path in the browser.
// ---------------------------------------------------------------------------
function localDriver() {
  const root = () => path.resolve(config.localStorageDir);
  const fileFor = (key) => {
    const file = path.resolve(root(), key);
    if (!file.startsWith(root() + path.sep)) throw new Error('Invalid storage key');
    return file;
  };
  const sign = (key, exp) => crypto.createHmac('sha256', config.sessionSecret).update(`upload:${key}:${exp}`).digest('hex');

  return {
    async createUploadUrl(key, contentType) {
      const exp = Date.now() + UPLOAD_URL_SECONDS * 1000;
      const qs = new URLSearchParams({ key, exp: String(exp), sig: sign(key, exp) });
      return { url: `/local-storage/upload?${qs}`, method: 'PUT', headers: { 'Content-Type': contentType } };
    },

    async inspect(key) {
      try {
        const file = fileFor(key);
        const stat = await fs.stat(file);
        const handle = await fs.open(file, 'r');
        try {
          const head = Buffer.alloc(16);
          const { bytesRead } = await handle.read(head, 0, 16, 0);
          return { size: stat.size, head: head.subarray(0, bytesRead) };
        } finally {
          await handle.close();
        }
      } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
      }
    },

    async read(key) {
      return fs.readFile(fileFor(key));
    },

    async copy(fromKey, toKey) {
      await fs.mkdir(path.dirname(fileFor(toKey)), { recursive: true });
      await fs.copyFile(fileFor(fromKey), fileFor(toKey));
    },

    async put(key, buffer) {
      await fs.mkdir(path.dirname(fileFor(key)), { recursive: true });
      await fs.writeFile(fileFor(key), buffer);
    },

    async remove(key) {
      await fs.rm(fileFor(key), { force: true });
    },

    publicUrl(key) {
      return `/media/${key}`;
    },

    // Used only by the local upload route in src/app.js.
    verifyUpload(key, exp, sig) {
      const expected = sign(key, exp);
      const ok = typeof sig === 'string' && sig.length === expected.length
        && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
      return ok && Number(exp) > Date.now() && key.startsWith('pending/');
    },
    coversDir: () => path.join(root(), 'covers'),
  };
}

let driver;
export function storage() {
  if (!driver) driver = config.storageDriver === 's3' ? s3Driver() : localDriver();
  return driver;
}

// JPEG or PNG, decided from the file's first bytes rather than the declared type.
export function sniffImageType(head) {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { contentType: 'image/jpeg', ext: 'jpg' };
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (head.length >= 8 && png.every((b, i) => head[i] === b)) return { contentType: 'image/png', ext: 'png' };
  return null;
}

export const coverUrl = (key) => (key ? storage().publicUrl(key) : null);
