/**
 * A "contains" pattern for SQLite LIKE with the typed text taken literally.
 *
 * `%` and `_` used to be stripped from search terms, so "10%" searched for "10"
 * and "_" alone listed everything. Every query using this pattern must say
 * `ESCAPE '\'`.
 */
export function containsPattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`
}
