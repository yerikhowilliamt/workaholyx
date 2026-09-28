import { uuidv7 } from '../database/uuidv7.js';

const requestIds = new WeakMap<object, string>();

/**
 * The ID of an HTTP request, created by the server on first use and stable for
 * the request's lifetime. An incoming header is never trusted here; B0.10
 * attaches the ID to every request and accepts one only from the configured
 * proxy (System Design §7.4).
 */
export function requestIdOf(request: object): string {
  let id = requestIds.get(request);
  if (id === undefined) {
    id = uuidv7();
    requestIds.set(request, id);
  }
  return id;
}
