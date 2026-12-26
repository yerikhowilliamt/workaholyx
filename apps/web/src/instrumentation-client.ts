// Next.js runs this in the browser before any code of the app, on its error page too. An error
// thrown here would stop every page.

import { takeEmailedToken } from './lib/emailed-token';
import { rememberLoadedPage } from './lib/google';

// Zod tries out `new Function` when a schema is made, which the content security policy blocks and
// the browser reports as a violation. `jitless` stops that, but only when it is set before the
// first schema: too early for `z.config()` in a module that imports the contracts.
Object.assign(globalThis, { __zod_globalConfig: { jitless: true } });

// Imports run before the line above, so nothing imported here may make a schema.
takeEmailedToken();
rememberLoadedPage();
