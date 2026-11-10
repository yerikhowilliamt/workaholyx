import { type CustomDecorator, SetMetadata } from '@nestjs/common';

// Route marks read by the global session guard. Every route needs a session with a verified
// email unless it carries a mark; a mark on the controller or on the method applies.

export const PUBLIC_ROUTE = 'workaholyx:public-route';
export const ALLOW_UNVERIFIED_ROUTE = 'workaholyx:allow-unverified-route';

/** No session needed; the guard does not read the session cookie at all. */
export const Public = (): CustomDecorator => SetMetadata(PUBLIC_ROUTE, true);

/** A session is needed, but its email does not have to be verified. */
export const AllowUnverified = (): CustomDecorator => SetMetadata(ALLOW_UNVERIFIED_ROUTE, true);
