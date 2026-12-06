// One-shot job runner:  npm run jobs   (or `node src/jobs/run.js` in the container)
//
// AWS-INTEGRATION [6: Amazon EventBridge Scheduler]
// Option (b) from src/jobs/index.js: an EventBridge schedule with
// rate(15 minutes) targets ECS RunTask with this file as the command override,
// using the same task definition (and therefore the same role and secret) as
// the web service.

import { loadConfig } from '../config.js';
import { closePool } from '../db.js';
import { runJobs } from './index.js';

await loadConfig();
try {
  console.log(JSON.stringify(await runJobs()));
} finally {
  await closePool();
}
