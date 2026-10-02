// Addresses of the Compose services for integration tests that put a
// TcpProxy in front of them (see ./tcp-proxy.ts). Values come from the root
// .env (loaded by withDatabase) or the Compose defaults, all fake.
import type { StorageEnvironment } from '../../config/environment.js';
import { withDatabase, workerDatabaseName } from './database.js';

/** Host and port of the Compose PostgreSQL that this worker's database lives on. */
export function realDatabaseAddress(): { host: string; port: number } {
  const url = new URL(withDatabase(workerDatabaseName()));
  return { host: url.hostname, port: Number(url.port === '' ? '5432' : url.port) };
}

/** `DATABASE_URL` for this worker's database, but through `port` on loopback. */
export function databaseUrlThrough(port: number): string {
  const url = new URL(withDatabase(workerDatabaseName()));
  url.hostname = '127.0.0.1';
  url.port = String(port);
  return url.toString();
}

export function realMinioPort(): number {
  withDatabase(workerDatabaseName()); // loads the root .env
  return Number(process.env.MINIO_API_PORT ?? '9000');
}

/** The Compose MinIO and its attachments bucket, reached through `port`. */
export function minioStorageThrough(port: number, bucket?: string): StorageEnvironment {
  withDatabase(workerDatabaseName()); // loads the root .env
  return {
    bucket: bucket ?? process.env.S3_BUCKET_ATTACHMENTS ?? 'workaholyx-attachments',
    endpoint: `http://127.0.0.1:${String(port)}`,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.MINIO_ROOT_USER ?? 'workaholyx_dev',
      secretAccessKey: process.env.MINIO_ROOT_PASSWORD ?? 'workaholyx_dev_only_not_secret',
    },
  };
}

/** The Compose Mailpit: SMTP port and the HTTP API/UI port, from the root .env or the defaults. */
export function mailpitPorts(): { smtp: number; http: number } {
  withDatabase(workerDatabaseName()); // loads the root .env
  return {
    smtp: Number(process.env.MAILPIT_SMTP_PORT ?? '1025'),
    http: Number(process.env.MAILPIT_UI_PORT ?? '8025'),
  };
}
