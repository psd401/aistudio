/**
 * Drizzle puts every bound value into a failed query's message ("Failed query:
 * … params: …") and so into its stack. Those values are people's data, and
 * callers log both, so take them out where the query runs. The SQL and the
 * PostgreSQL error (`cause`) stay.
 *
 * Checked by shape, not `instanceof`, so it holds across copies of drizzle-orm.
 */
export function redactQueryValues(error: unknown): unknown {
  if (!(error instanceof Error) || !("query" in error) || !("params" in error)) {
    return error
  }
  const original = error.message
  if (!original.startsWith("Failed query: ")) return error
  const redacted = `Failed query: ${String(error.query)}\nparams: [redacted]`
  error.message = redacted
  // A replacer function, because `$` in the SQL is special in a plain string.
  error.stack = error.stack?.replace(original, () => redacted)
  error.params = []
  return error
}

/** Run `work`, and strip the bound values from the error if it fails. */
export async function withRedactedErrors<T>(
  work: Promise<T> | PromiseLike<T>
): Promise<T> {
  try {
    return await work
  } catch (error) {
    throw redactQueryValues(error)
  }
}
