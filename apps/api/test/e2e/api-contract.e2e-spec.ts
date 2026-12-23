// The freeze of API v1: the routes the application serves, the error codes with their HTTP
// status and the Socket.IO event names must equal the committed snapshot
// (packages/contracts/src/api-v1.snapshot.json). After the Backend Gate a change to any of them
// is an approval item, so it fails here until the project owner has approved the change and the
// snapshot is updated:
//
//   UPDATE_API_CONTRACT=1 pnpm --filter @workaholyx/api test --selectProjects e2e --testPathPatterns api-contract
//   pnpm exec prettier --write packages/contracts/src/api-v1.snapshot.json
//
// The snapshot holds names only. The shape of a body is in packages/contracts and is not frozen
// by this test.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { ERROR_HTTP_STATUS } from '@workaholyx/contracts';
import { z } from 'zod';
import { appGet, setupGovernanceApp } from '../support/governance-app';

setupGovernanceApp();

const SNAPSHOT_PATH = join(__dirname, '../../../../packages/contracts/src/api-v1.snapshot.json');
const REALTIME_SOURCE = join(__dirname, '../../src/modules/realtime');

const snapshotSchema = z.strictObject({
  routes: z.array(z.string()),
  errorCodes: z.record(z.string(), z.number()),
  socketEvents: z.strictObject({
    clientToServer: z.array(z.string()),
    serverToClient: z.array(z.string()),
  }),
});
type Snapshot = z.infer<typeof snapshotSchema>;

const sorted = (values: Iterable<string>): string[] => [...new Set(values)].sort();

/** A path as a request holds it: one slash between the parts, none at the end. */
const joinPath = (...parts: string[]): string =>
  `/${parts
    .flatMap((part) => part.split('/'))
    .filter((part) => part !== '')
    .join('/')}`;

const asPaths = (metadata: unknown): string[] =>
  (Array.isArray(metadata) ? metadata : [metadata]).map((path) =>
    typeof path === 'string' ? path : '',
  );

/** `METHOD /path` of every handler of every controller the running application registered. */
function liveRoutes(): string[] {
  const routes: string[] = [];
  for (const module of appGet(ModulesContainer).values()) {
    for (const { metatype } of module.controllers.values()) {
      if (typeof metatype !== 'function') continue;
      const prefixes = asPaths(Reflect.getMetadata(PATH_METADATA, metatype));
      const prototype = metatype.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(prototype)) {
        const handler = prototype[name];
        if (typeof handler !== 'function') continue;
        const method: unknown = Reflect.getMetadata(METHOD_METADATA, handler);
        const verb = typeof method === 'number' ? RequestMethod[method] : undefined;
        if (verb === undefined) continue;
        for (const prefix of prefixes) {
          for (const path of asPaths(Reflect.getMetadata(PATH_METADATA, handler))) {
            routes.push(`${verb} ${joinPath(prefix, path)}`);
          }
        }
      }
    }
  }
  return sorted(routes);
}

/**
 * The event names the realtime module registers or emits, read from its source: the names are
 * string literals in the gateway and nowhere else, and a client-side name cannot be read from a
 * running server without a socket per event. shortcut: a name built at run time is not seen, so
 * the realtime module keeps literals; upgrade to one exported table of names when the contract
 * package may change.
 */
function liveSocketEvents(): Snapshot['socketEvents'] {
  const source = readdirSync(REALTIME_SOURCE)
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'))
    .map((file) => readFileSync(join(REALTIME_SOURCE, file), 'utf8'))
    .join('\n');
  const namesOf = (pattern: RegExp): string[] =>
    sorted([...source.matchAll(pattern)].map((match) => match[1] ?? ''));
  return {
    clientToServer: namesOf(/\bsocket\.on\('([^']+)'/g),
    serverToClient: namesOf(/\.emit\('([^']+)'/g),
  };
}

function live(): Snapshot {
  return {
    routes: liveRoutes(),
    errorCodes: Object.fromEntries(
      Object.entries(ERROR_HTTP_STATUS).sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
    socketEvents: liveSocketEvents(),
  };
}

function committed(): Snapshot {
  return snapshotSchema.parse(JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8')));
}

describe('the frozen API v1 contract', () => {
  // After the application started (setupGovernanceApp's own beforeAll comes first).
  beforeAll(() => {
    if (process.env.UPDATE_API_CONTRACT === '1') {
      writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(live(), null, 2)}\n`);
    }
  });

  it('serves exactly the routes of the snapshot', () => {
    const now = new Set(liveRoutes());
    const frozen = new Set(committed().routes);
    expect({
      added: [...now].filter((route) => !frozen.has(route)),
      removed: [...frozen].filter((route) => !now.has(route)),
    }).toEqual({ added: [], removed: [] });
  });

  it('has exactly the error codes of the snapshot, each with its HTTP status', () => {
    expect(live().errorCodes).toEqual(committed().errorCodes);
  });

  it('uses exactly the socket event names of the snapshot', () => {
    expect(liveSocketEvents()).toEqual(committed().socketEvents);
  });

  it('finds the routes and the events it is meant to compare, so an empty reading cannot pass', () => {
    const now = live();
    expect(now.routes.length).toBeGreaterThan(80);
    expect(now.routes).toContain('GET /health/live');
    expect(now.socketEvents.clientToServer.length).toBeGreaterThan(0);
    expect(now.socketEvents.serverToClient.length).toBeGreaterThan(0);
  });
});
