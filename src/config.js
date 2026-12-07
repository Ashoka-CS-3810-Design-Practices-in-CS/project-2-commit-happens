// Central configuration. Everything environment-specific is read here, so the
// rest of the code never touches process.env.

import { fetchAppSecret } from './aws/secrets.js';

const env = process.env;
const DEV_SESSION_SECRET = 'dev-only-secret-change-me';

export const config = {
  env: env.NODE_ENV || 'development',
  port: Number(env.PORT || 3000),
  // Set HOST=127.0.0.1 when a reverse proxy on the same machine (nginx) fronts the app.
  host: env.HOST || undefined,

  // AWS-INTEGRATION [1: Amazon RDS for PostgreSQL]
  // Locally this points at the docker-compose Postgres. On AWS it must be the
  // RDS endpoint, e.g.
  //   postgres://library_app:<password>@<instance>.<id>.ap-south-1.rds.amazonaws.com:5432/ashoka_library
  // with DB_SSL=true. Prefer delivering it through Secrets Manager (below)
  // instead of a plain environment variable.
  databaseUrl: env.DATABASE_URL || 'postgres://library:library_dev@127.0.0.1:5455/ashoka_library',
  dbSsl: env.DB_SSL === 'true',

  sessionSecret: env.SESSION_SECRET || DEV_SESSION_SECRET,
  sessionHours: 12,
  // Set SECURE_COOKIES=false only for a production run that is served over plain HTTP.
  secureCookies: env.SECURE_COOKIES !== 'false',
  emailDomain: (env.ALLOWED_EMAIL_DOMAIN || 'ashoka.edu.in').toLowerCase(),

  // 'local' | 's3'   -> src/aws/storage.js
  storageDriver: env.STORAGE_DRIVER || 'local',
  localStorageDir: env.LOCAL_STORAGE_DIR || 'var/storage',
  // 'console' | 'ses' -> src/aws/mailer.js
  mailDriver: env.MAIL_DRIVER || 'console',
  // 'inprocess' | 'external' -> src/jobs/index.js
  jobsDriver: env.JOBS_DRIVER || 'inprocess',
  jobsToken: env.JOBS_TOKEN || '',

  // Google Books API key (optional): fills in missing years, publishers,
  // descriptions and authors by ISBN. Free; about 1,000 lookups a day by default.
  googleBooksKey: env.GOOGLE_BOOKS_API_KEY || '',

  aws: {
    region: env.AWS_REGION || 'ap-south-1',
    // AWS-INTEGRATION [3: Amazon S3] private bucket that holds cover images.
    s3Bucket: env.S3_BUCKET || '',
    // AWS-INTEGRATION [4: Amazon CloudFront] distribution in front of the bucket.
    cloudfrontDomain: env.CLOUDFRONT_DOMAIN || '',
    // AWS-INTEGRATION [5: Amazon SES] verified sender identity.
    sesFrom: env.SES_FROM_ADDRESS || '',
    // AWS-INTEGRATION [2: AWS Secrets Manager] ARN of the application secret.
    appSecretArn: env.APP_SECRET_ARN || '',
  },

  // Library rules (Assignment 4, assumptions 2 and 3).
  campusTimeZone: 'Asia/Kolkata',
  holdLimit: 5,
  pickupHours: 48,
  defaultLoanDays: 14,
  coverMaxBytes: 2 * 1024 * 1024,
  maxEmailAttempts: 5,
  // Discussion rooms on public reading lists.
  chatMaxLength: 1000,
  chatBurst: 5, // at most this many messages per user per list...
  chatBurstSeconds: 30, // ...within this many seconds
};

// Called once at start-up, before the database pool is created.
export async function loadConfig() {
  // AWS-INTEGRATION [2: AWS Secrets Manager]
  // When APP_SECRET_ARN is set, DATABASE_URL, SESSION_SECRET and JOBS_TOKEN are
  // read from that secret so that no credential sits in the repository, the
  // container image or the task definition.
  if (config.aws.appSecretArn) {
    const secret = await fetchAppSecret(config.aws.appSecretArn, config.aws.region);
    if (secret.DATABASE_URL) config.databaseUrl = secret.DATABASE_URL;
    if (secret.SESSION_SECRET) config.sessionSecret = secret.SESSION_SECRET;
    if (secret.JOBS_TOKEN) config.jobsToken = secret.JOBS_TOKEN;
  }

  if (config.env === 'production') {
    const problems = [];
    if (config.sessionSecret === DEV_SESSION_SECRET) problems.push('SESSION_SECRET is still the development default');
    if (config.storageDriver === 's3' && !config.aws.s3Bucket) problems.push('STORAGE_DRIVER=s3 needs S3_BUCKET');
    if (config.mailDriver === 'ses' && !config.aws.sesFrom) problems.push('MAIL_DRIVER=ses needs SES_FROM_ADDRESS');
    if (config.jobsDriver === 'external' && !config.jobsToken) problems.push('JOBS_DRIVER=external needs JOBS_TOKEN');
    if (problems.length) throw new Error(`Refusing to start: ${problems.join('; ')}`);
  }
  return config;
}
