// One half of the worker isolation proof; the other half is
// worker-isolation-b.int-spec.ts. See ./worker-isolation.ts.
import { describeWorkerIsolation } from './worker-isolation.js';

describeWorkerIsolation('isolation-a', 'isolation-b');
