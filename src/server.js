// Entry point:  npm start

import { loadConfig } from './config.js';
import { closePool } from './db.js';
import { log } from './http.js';
import { createApp } from './app.js';
import { startInProcessJobs } from './jobs/index.js';

const config = await loadConfig();
const app = createApp();

// AWS-INTEGRATION [7: compute]
// The container listens on PORT over plain HTTP on all interfaces; the load
// balancer in front provides HTTPS. Works unchanged on ECS Fargate, Elastic
// Beanstalk (Docker platform), App Runner or a plain EC2 instance.
const server = app.listen(config.port, config.host, () => {
  log('info', 'ashoka-catalogiq listening', {
    port: config.port, env: config.env,
    storage: config.storageDriver, mail: config.mailDriver, jobs: config.jobsDriver,
  });
});
const stopJobs = startInProcessJobs();

// ECS sends SIGTERM on deploys and scale-in: finish in-flight requests, then exit.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    stopJobs();
    server.close(async () => {
      await closePool();
      process.exit(0);
    });
  });
}
