/**
 * Framework-neutral core logger.
 *
 * Used where an application-specific logger would otherwise be required
 * (schema sync etc.), so the main package stays framework-neutral. Output
 * format is close to Nest-style: `[<context>] message`.
 */
export class YdbDevLogger {
  constructor(private readonly context: string) {}

  private format(message: unknown): string {
    return `[${this.context}] ${String(message)}`;
  }

  log(message: unknown): void {
    console.log(this.format(message));
  }

  warn(message: unknown): void {
    console.warn(this.format(message));
  }
}
