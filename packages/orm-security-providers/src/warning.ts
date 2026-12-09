const RED_BOLD = '\x1b[1;31m';
const RESET = '\x1b[0m';

/** Sink used by tests to capture the one-time warning. */
export type LocalProviderWarningSink = (message: string) => void;

/**
 * Loud one-time warning equivalent to the ORM test-provider warning.
 *
 * The raw providers keep key material in process memory, outside any KMS/HSM
 * boundary. The contract requires an explicit warning on construction so a
 * self-managed deployment cannot mistake them for a production KMS.
 */
export function emitLocalProviderWarning(
  providerId: string,
  sink?: LocalProviderWarningSink,
): void {
  const write = sink ?? ((message: string): void => console.warn(message));
  write(`${RED_BOLD}
======================================================================
==  WARNING: LOCAL RAW SECURITY PROVIDER (NOT A KMS)
======================================================================
==  Provider "${providerId}" keeps raw key material inside this process.
==  It is intended for local development, tests and explicitly
==  self-managed installations ONLY.
==  There is no HSM/KMS isolation, no remote audit trail and no automatic
==  key-version lifecycle. NEVER present it as a production KMS substitute.
======================================================================${RESET}`);
}
