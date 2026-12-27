/**
 * Settings every connection to the live database needs.
 *
 * `synchronous = FULL` because WAL's usual NORMAL may drop the last committed
 * transactions when the power goes, and here those are sales the customer has
 * already paid for and walked away with.
 */
export function configureConnection(db: { pragma: (source: string) => unknown }): void {
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = FULL')
  db.pragma('foreign_keys = ON')
}
