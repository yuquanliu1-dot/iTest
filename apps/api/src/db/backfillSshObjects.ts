/**
 * Backfill for the environment object type rename 'syslog' → 'ssh' (2026-11-16).
 *
 * The syslog object was a narrow "log file over SSH" descriptor; it is now a generic SSH host
 * (host / port / user / credential) used by the runCommand step. The stored type string is rewritten
 * so the new code reads one type only.
 *
 * Idempotent: only rows still carrying the old type are touched, and the payload is left untouched —
 * its filePath is what the retired observeLog step still reads. The runtime also accepts the old type
 * on read, so a database that has not been backfilled yet keeps working.
 *
 * The parameter is relaxed to a structured query: compatible with both pg.Pool and migrate.ts's pg.Client.
 */
export async function backfillSshObjects(client: { query: (sql: string) => Promise<unknown> }): Promise<void> {
  // Table existence probe: skip entirely when the table is not there yet (fresh DB, pre-push).
  const t = (await client.query(
    `SELECT table_name FROM information_schema.tables WHERE table_name = 'environment_objects'`,
  )) as { rows: Array<{ table_name: string }> };
  if (!t.rows.some((r) => r.table_name === 'environment_objects')) return;

  await client.query(
    `UPDATE environment_objects SET object_type = 'ssh' WHERE object_type = 'syslog'`,
  );
}
