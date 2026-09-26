// One half of the worker isolation proof; the other half is
// worker-isolation-a.int-spec.ts. See ./worker-isolation.ts.
import { describeWorkerIsolation } from './worker-isolation.js';

describeWorkerIsolation('isolation-b', 'isolation-a');
