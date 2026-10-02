// The email port (B1.4). Handlers depend on this interface, not on a vendor:
// SMTP to Mailpit locally; the production provider is chosen in FV (phase
// plan §4).

export interface EmailMessage {
  readonly to: string;
  readonly subject: string;
  /** Plain text only. */
  readonly text: string;
  /**
   * A stable Message-ID per job and token, so a duplicate delivery after a
   * lost result carries the same ID (System Design §4.7, stable provider keys).
   */
  readonly messageId: string;
}

export interface EmailTransport {
  /** Resolves once the server accepted the message; rejects otherwise. */
  send(message: EmailMessage): Promise<void>;
}

/** Injection token for the process's `EmailTransport`. */
export const EMAIL_TRANSPORT = Symbol('EMAIL_TRANSPORT');
