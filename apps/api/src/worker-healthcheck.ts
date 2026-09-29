// Container healthcheck of the worker (B0.11): `node dist/worker-healthcheck.js`.
// Exit 0 when the readiness file the worker keeps is fresh and not `not_ready`,
// 1 otherwise. It prints nothing and reads only WORKER_READINESS_FILE (or the
// default path), so it needs no database or S3 setting.
import { workerReadinessFileFrom } from './config/environment.js';
import { readWorkerHealth } from './worker/worker-health.js';

const healthy = await readWorkerHealth(workerReadinessFileFrom(process.env));
process.exit(healthy ? 0 : 1);
