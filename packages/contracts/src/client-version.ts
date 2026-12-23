/**
 * The client compatibility version (System Design §6.1, D-10). It is a separate number from
 * every entity version: the client sends `CLIENT_VERSION` on every request, and the API refuses a
 * command from a client below `MIN_CLIENT_VERSION` with 409 `CLIENT_OUTDATED`, so a tab that
 * outlived a deployment stops sending incompatible commands but can still read, keep its draft,
 * reconcile its unknown operations (`POST /operations/:operationId/reconcile` is never refused)
 * and reload. A request without the header counts as current.
 *
 * Raise `CLIENT_VERSION` with a change a running client cannot follow, and `MIN_CLIENT_VERSION`
 * only when the API stops accepting the commands of older clients.
 */

/** The request header, lower-cased as Node.js presents it. Its value is a positive integer. */
export const CLIENT_VERSION_HEADER = 'x-client-version';

/** The version this contract describes; the frontend sends it. */
export const CLIENT_VERSION = 1;

/** The lowest version whose commands the API accepts. */
export const MIN_CLIENT_VERSION = 1;
