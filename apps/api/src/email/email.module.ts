import { Module } from '@nestjs/common';

import { ENVIRONMENT, TUNING_VALUES } from '../config/config.module.js';
import type { Environment } from '../config/environment.js';
import type { TuningValues } from '../config/tuning-values.js';
import { IdentityModule } from '../identity/identity.module.js';
import { JobsModule } from '../jobs/jobs.module.js';
import { EMAIL_TRANSPORT } from './email-transport.js';
import { SendEmailHandler } from './send-email.handler.js';
import { SmtpEmailTransport } from './smtp-email-transport.js';

/**
 * Outgoing email: the SMTP transport and the SEND_EMAIL handler, which
 * registers itself with the job runner. Imported by the worker only; the API
 * enqueues email jobs and never sends.
 */
@Module({
  imports: [JobsModule, IdentityModule],
  providers: [
    {
      provide: EMAIL_TRANSPORT,
      inject: [ENVIRONMENT, TUNING_VALUES],
      useFactory: (environment: Environment, tuning: TuningValues) =>
        new SmtpEmailTransport(environment.mail, tuning.email),
    },
    SendEmailHandler,
  ],
})
export class EmailModule {}
