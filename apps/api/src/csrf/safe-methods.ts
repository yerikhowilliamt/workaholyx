/**
 * Methods that must not change state (RFC 9110 §9.2.1). Every other method,
 * including any a later route adds, is treated as state-changing (B1.9).
 */
export const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);
