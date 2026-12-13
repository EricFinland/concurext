/**
 * node:sqlite prints "ExperimentalWarning: SQLite is an experimental feature" on some Node
 * versions. The daemon depends on it on purpose, so that one warning is noise in every
 * command's output and in daemon.log. Every other warning still prints.
 */
export function quietSqliteWarning(): void {
  const original = process.emitWarning;
  const filtered = function (this: unknown, warning: string | Error, ...rest: unknown[]) {
    const first = rest[0];
    const type =
      typeof first === "string"
        ? first
        : first && typeof first === "object" && "type" in first
          ? (first as { type?: unknown }).type
          : warning instanceof Error
            ? warning.name
            : undefined;
    const message = typeof warning === "string" ? warning : warning?.message;
    if (
      type === "ExperimentalWarning" &&
      /^SQLite is an experimental feature/.test(message ?? "")
    ) {
      return;
    }
    return (original as (...args: unknown[]) => void).call(process, warning, ...rest);
  };
  process.emitWarning = filtered as typeof process.emitWarning;
}
