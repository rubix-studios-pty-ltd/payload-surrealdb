import { randomUUID } from 'node:crypto'
import { type PostgresAdapter } from '@payloadcms/db-postgres'
import { sql } from 'drizzle-orm'

const guardTable = 'payload_surrealdb_migration_guard'

type Operation = 'migrate' | 'fresh'

type Guard = {
  owner: string
  operation: string
  started_at: string | Date
}

export function assertGuardName(adapter: PostgresAdapter): void {
  if (Object.hasOwn(adapter.rawTables, guardTable)) {
    throw new Error(`Reserved SurrealDB migration table: ${guardTable}`)
  }
}

async function tableExists(adapter: PostgresAdapter): Promise<boolean> {
  const { rows } = await adapter.drizzle.execute(sql`
    SELECT COUNT(*) AS "exists"
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = ${guardTable}
  `)

  const count = Number(rows[0]?.exists)

  if (!Number.isInteger(count) || count < 0) {
    throw new Error('Could not verify SurrealDB migration guard table')
  }

  return count > 0
}

async function readGuard(adapter: PostgresAdapter): Promise<Guard | undefined> {
  assertGuardName(adapter)

  if (!(await tableExists(adapter))) {
    return undefined
  }

  const { rows } = await adapter.drizzle.execute<Guard>(sql`
    SELECT "owner", "operation", "started_at"
    FROM "payload_surrealdb_migration_guard"
    LIMIT 1
  `)

  return rows[0]
}

export async function assertMigration(adapter: PostgresAdapter): Promise<void> {
  const guard = await readGuard(adapter)

  if (guard) {
    throw new Error(
      'A SurrealDB migration is active or incomplete. Inspect the database and migration history ' +
        `before clearing ${guardTable} and retrying.`
    )
  }
}

export async function reserveMigration(
  adapter: PostgresAdapter,
  operation: Operation,
  owner: string = `migration-${randomUUID()}`
): Promise<string> {
  await assertMigration(adapter)

  if (!(await tableExists(adapter))) {
    await adapter.drizzle.execute(sql`
      CREATE TABLE "payload_surrealdb_migration_guard" (
        "id" integer PRIMARY KEY,
        "owner" text NOT NULL,
        "operation" text NOT NULL,
        "started_at" timestamp(3) with time zone NOT NULL
      )
    `)
  }

  await adapter.drizzle.execute(sql`
    INSERT INTO "payload_surrealdb_migration_guard" ("id", "owner", "operation", "started_at")
    VALUES (1, ${owner}, ${operation}, ${new Date().toISOString()})
  `)

  return owner
}

export async function releaseMigration(adapter: PostgresAdapter, owner: string): Promise<void> {
  const guard = await readGuard(adapter)

  if (guard?.owner !== owner) {
    throw new Error('SurrealDB migration guard is missing or has changed ownership')
  }

  const { rows } = await adapter.drizzle.execute<{ id: number }>(sql`
    DELETE FROM "payload_surrealdb_migration_guard"
    WHERE "id" = 1 AND "owner" = ${owner}
    RETURNING "id"
  `)

  if (rows.length !== 1 || Number(rows[0]?.id) !== 1) {
    throw new Error('Could not confirm SurrealDB migration guard release')
  }
}
