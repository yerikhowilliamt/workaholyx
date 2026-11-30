// Time limit for every test and hook of the projects that use PostgreSQL. Setting up a database
// clones the migrated template and empties its tables; measured during full parallel runs on the
// Compose stack, one clone took up to 3.4 s and one TRUNCATE of every table up to 4.9 s, so
// Jest's default of 5 s failed hooks and tests that only set up a database. 30 s leaves a wide
// margin over both worst cases together (about 8.3 s). A test that hangs still fails, only
// later; a lock wait that never happens is reported by the barrier helper's waitUntilBlocked
// (10 s) with its own message.
jest.setTimeout(30_000);
