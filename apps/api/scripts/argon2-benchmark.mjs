// Argon2id parameter benchmark (B1.5). Not part of the build or the image: it is
// mounted into a container of the production image and run there, one container
// per parameter set, so the cgroup peak belongs to that set alone:
//
//   docker run --rm --platform linux/arm64 --memory 2g --memory-swap 2g --cpus 2 \
//     -v "$PWD/apps/api/scripts:/app/apps/api/scripts:ro" --entrypoint node \
//     workaholyx-api:<tag> scripts/argon2-benchmark.mjs --m 19456 --t 2 --p 1
//
// Prints one JSON line: the parameters, p50/p95/max of hash and verify times
// (milliseconds), the process peak RSS and the container's cgroup memory peak
// (MiB), and the platform. With --concurrency N, N hashes run at once (each timed
// on its own), as N simultaneous logins would on libuv's thread pool.
import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import process from 'node:process';

import argon2 from 'argon2';

function parseArgs(argv) {
  const options = { m: 19456, t: 2, p: 1, samples: 50, warmup: 5, concurrency: 1 };
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].replace(/^--/, '');
    if (!(name in options)) throw new Error(`unknown option --${name}`);
    const value = Number(argv[i + 1]);
    if (!Number.isInteger(value) || value < 1)
      throw new Error(`--${name} needs a positive integer`);
    options[name] = value;
  }
  return options;
}

function percentile(sorted, fraction) {
  // Nearest rank: the smallest sample with at least `fraction` of samples at or below it.
  return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)];
}

function summary(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const round = (ms) => Math.round(ms * 10) / 10;
  return {
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    max: round(sorted[sorted.length - 1]),
  };
}

function readCgroup(file) {
  try {
    return readFileSync(`/sys/fs/cgroup/${file}`, 'utf8').trim();
  } catch {
    return null;
  }
}

const mib = (bytes) => Math.round((bytes / 1024 / 1024) * 10) / 10;

async function timed(fn) {
  const start = process.hrtime.bigint();
  await fn();
  return Number(process.hrtime.bigint() - start) / 1e6;
}

const options = parseArgs(process.argv.slice(2));
const hashOptions = {
  type: argon2.argon2id,
  memoryCost: options.m,
  timeCost: options.t,
  parallelism: options.p,
  hashLength: 32,
};
// A fixed, obviously fake 16-character password; its length does not change the cost.
const password = 'benchmark-only-1';
const baselineRssMiB = mib(process.memoryUsage.rss());

for (let i = 0; i < options.warmup; i += 1) await argon2.hash(password, hashOptions);

const hashTimes = [];
const verifyTimes = [];
let encoded = '';
for (let done = 0; done < options.samples; done += options.concurrency) {
  const batch = Math.min(options.concurrency, options.samples - done);
  const results = await Promise.all(
    Array.from({ length: batch }, () =>
      timed(async () => {
        encoded = await argon2.hash(password, hashOptions);
      }),
    ),
  );
  hashTimes.push(...results);
}
for (let i = 0; i < Math.min(options.samples, 20); i += 1) {
  verifyTimes.push(
    await timed(async () => {
      if (!(await argon2.verify(encoded, password))) throw new Error('verify failed');
    }),
  );
}

const peak = readCgroup('memory.peak');
const limit = readCgroup('memory.max');
process.stdout.write(
  JSON.stringify({
    params: { m: options.m, t: options.t, p: options.p },
    memoryPerHashMiB: Math.round((options.m / 1024) * 10) / 10,
    concurrency: options.concurrency,
    samples: hashTimes.length,
    hashMs: summary(hashTimes),
    verifyMs: summary(verifyTimes),
    baselineRssMiB,
    // maxRSS is in KiB.
    peakRssMiB: mib(process.resourceUsage().maxRSS * 1024),
    cgroupPeakMiB: peak === null ? null : mib(Number(peak)),
    cgroupLimitMiB: limit === null || limit === 'max' ? limit : mib(Number(limit)),
    platform: {
      arch: process.arch,
      cpu: cpus()[0]?.model ?? 'unknown',
      cpusVisible: cpus().length,
      cgroupCpuMax: readCgroup('cpu.max'),
      node: process.version,
      argon2: '0.45.1',
    },
  }) + '\n',
);
