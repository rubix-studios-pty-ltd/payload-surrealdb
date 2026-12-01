import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getMigrations, readMigrationFiles } from 'payload'
import { type PostgresAdapter } from '@payloadcms/db-postgres'
import { is, type SQLWrapper, StringChunk, sql } from 'drizzle-orm'

import { dropSchema } from './drop.js'
import { assertMigration, releaseMigration, reserveMigration } from './guard.js'
import { inlineAddedKeys, inlineKeys } from './initial.js'
import { planRemoval, remove } from './removal.js'
import { filePattern } from './sql/migration.js'
import { split } from './statements.js'

type Mode = 'migrate' | 'down' | 'fresh'
type Session = PostgresAdapter['sessions'][string]

const postgresHistory = `
  SELECT to_regclass('"payload_migrations"') AS exists;
`.trim()

const surrealHistory = `
  SELECT COUNT(*) AS "exists"
  FROM information_schema.tables
  WHERE table_schema = 'public'
    AND table_name = 'payload_migrations';
`.trim()

type MigrationState = {
  adapter: PostgresAdapter
  mode: Mode
  owner?: string
  migration?: string
  failure?: { error: unknown; statement?: number }
}

const scope = new AsyncLocalStorage<MigrationState>()

function getState(adapter: PostgresAdapter): MigrationState | undefined {
  const state = scope.getStore()

  return state?.adapter === adapter ? state : undefined
}

export function bindDatabase(adapter: PostgresAdapter): void {
  const db = adapter.drizzle
  const execute = db.execute.bind(db)

  db.execute = <Row extends Record<string, unknown>>(query: string | SQLWrapper) => {
    const state = getState(adapter)

    if (state?.mode !== 'migrate' && state?.mode !== 'fresh') {
      return execute<Row>(query)
    }

    return (async () => {
      let statement: number | undefined

      try {
        if (state.failure) {
          throw state.failure.error
        }

        const text = getText(query)

        if (!text) {
          return await execute<Row>(query)
        }

        const rewritten = inlineKeys(text)
        const statements = split(rewritten)

        if (statements.length <= 1) {
          statement = 1

          return await execute<Row>(rewritten !== text ? sql.raw(rewritten) : query)
        }

        let result: Awaited<ReturnType<typeof execute<Row>>> | undefined

        for (const [index, text] of inlineAddedKeys(statements).entries()) {
          statement = index + 1
          result = await execute<Row>(sql.raw(text))
        }

        return result
      } catch (error) {
        state.failure ??= { error, statement }

        throw error
      }
    })() as unknown as ReturnType<typeof execute<Row>>
  }
}

export async function startupMigrate(adapter: PostgresAdapter): Promise<void> {
  if (!existsSync(adapter.migrationDir)) {
    return
  }

  const migrations = await readMigrationFiles({ payload: adapter.payload })

  if (migrations.length) {
    const drizzle = adapter.drizzle
    const history = await adapter.execute({ drizzle, raw: postgresHistory })

    if (history.rows[0]?.exists) {
      const dev = await adapter.execute({
        drizzle,
        raw: 'SELECT "id" FROM "payload_migrations" WHERE "batch" = -1 LIMIT 1;',
      })

      if (dev.rows.length) {
        throw new Error('Automatic migrations cannot run after a Payload development schema push')
      }
    }
  }

  await adapter.migrate({ migrations })
}

export function bindMigrations(adapter: PostgresAdapter): void {
  const create = adapter.create.bind(adapter)
  const createMigration = adapter.createMigration.bind(adapter)
  const execute = adapter.execute.bind(adapter)
  const begin = adapter.beginTransaction.bind(adapter)
  const commit = adapter.commitTransaction.bind(adapter)
  const migrate = adapter.migrate.bind(adapter)
  const migrateDown = adapter.migrateDown.bind(adapter)
  const migrateReset = adapter.migrateReset.bind(adapter)
  const migrateFresh = adapter.migrateFresh.bind(adapter)

  const failures = new WeakMap<Session, unknown>()

  let active = false

  const runGuarded = async <Result>(
    mode: Mode,
    run: (state: MigrationState) => Promise<Result>
  ): Promise<Result> => {
    if (active) {
      throw new Error('A SurrealDB migration is already running on this adapter')
    }

    active = true

    const state: MigrationState = {
      adapter,
      mode,
    }

    try {
      await assertMigration(adapter)

      const result = await scope.run(state, () => {
        return run(state)
      })

      if (state.failure) {
        throw state.failure.error
      }

      if (state.owner) {
        await releaseMigration(adapter, state.owner)
      }

      return result
    } catch (error) {
      if (state.owner) {
        const statement = state.failure?.statement
        const position = statement === undefined ? '' : ` at SQL statement ${statement} of a batch`
        const migration = state.migration ? ` (${state.migration})` : ''

        adapter.payload.logger.error({
          msg: `SurrealDB ${mode}${migration} failed${position}. Inspect the migration guard, schema and history before retrying.`,
        })
      }

      throw error
    } finally {
      active = false
    }
  }

  adapter.create = (options) => {
    const state = getState(adapter)

    if (state?.failure && options.collection === 'payload-migrations') {
      return Promise.reject(state.failure.error)
    }

    return create(options)
  }

  adapter.createMigration = async (options) => {
    const directory = adapter.migrationDir
    const before = migrationFiles(directory)
    const result = await createMigration(options)

    const originalImport = `import { MigrateUpArgs, MigrateDownArgs, sql } from '${adapter.packageName}'`
    const typedImport = `import { type MigrateUpArgs, type MigrateDownArgs, sql } from '${adapter.packageName}'`

    for (const [file, modified] of migrationFiles(directory)) {
      if (before.get(file) === modified) {
        continue
      }

      const source = readFileSync(file, 'utf8')

      if (source.startsWith(`${originalImport}\n`)) {
        writeFileSync(file, typedImport + source.slice(originalImport.length))
      }
    }

    return result
  }

  adapter.execute = async (query) => {
    if (query.raw !== postgresHistory) {
      return execute(query)
    }

    const result = await execute({ ...query, raw: surrealHistory })

    return {
      ...result,
      rows: [{ exists: Number(result.rows[0]?.exists) > 0 }],
    }
  }

  adapter.migrate = (options) => {
    return runGuarded('migrate', async (state) => {
      const migrations =
        options?.migrations ?? (await readMigrationFiles({ payload: adapter.payload }))

      if (!migrations.length) {
        return migrate({ ...options, migrations })
      }

      if (migrations.some(({ up }) => typeof up !== 'function')) {
        throw new Error('SurrealDB requires valid forward migration functions')
      }

      const history = await migrationHistory(adapter)

      return migrate({
        ...options,
        migrations: migrations.map((migration) => {
          return {
            ...migration,
            async up(args) {
              state.migration = migration.name

              if (!state.owner) {
                state.owner = await reserveMigration(adapter, 'migrate')

                if ((await migrationHistory(adapter)) !== history) {
                  await releaseMigration(adapter, state.owner)
                  state.owner = undefined

                  throw new Error(
                    'Migration history changed during planning; retry the migration command'
                  )
                }
              }

              await migration.up(args)

              if (state.failure) {
                throw state.failure.error
              }
            },
          }
        }),
      })
    })
  }

  adapter.migrateDown = (...args) => {
    return runGuarded('down', () => {
      return migrateDown(...args)
    })
  }

  adapter.migrateReset = (...args) => {
    return runGuarded('down', () => {
      return migrateReset(...args)
    })
  }

  adapter.migrateFresh = (...args) => {
    return runGuarded('fresh', () => {
      return migrateFresh(...args)
    })
  }

  adapter.migrateRefresh = () => {
    return refreshMigrations(adapter)
  }

  adapter.beginTransaction = async (...args) => {
    const mode = getState(adapter)?.mode

    if (mode === 'migrate' || mode === 'fresh') {
      return null
    }

    const id = await begin(...args)
    const session = id === null ? undefined : adapter.sessions[id]

    if (session && mode === 'down') {
      bindRollbackSQL(session, failures)
    }

    return id
  }

  adapter.commitTransaction = async (incoming) => {
    if (!getState(adapter)) {
      return commit(incoming)
    }

    const id = await incoming
    const session = adapter.sessions[id]

    if (session && failures.has(session)) {
      try {
        await adapter.rollbackTransaction(id)
      } catch (error) {
        adapter.payload.logger.error({
          err: error,
          msg: 'SurrealDB migration rollback failed; verify the database state.',
        })
      }

      throw failures.get(session)
    }

    return commit(id)
  }

  adapter.dropDatabase = async () => {
    const state = getState(adapter)

    if (state?.mode === 'fresh') {
      const migrations = await readMigrationFiles({ payload: adapter.payload })

      if (!migrations.length || migrations.some(({ up }) => typeof up !== 'function')) {
        throw new Error('migrate:fresh requires valid migration files to rebuild the schema')
      }

      state.owner = await reserveMigration(adapter, 'fresh')

      await dropSchema(adapter)
      await reserveMigration(adapter, 'fresh', state.owner)

      return
    }

    await assertMigration(adapter)
    await dropSchema(adapter)
  }
}

async function migrationHistory(adapter: PostgresAdapter): Promise<string> {
  const history = await adapter.execute({ drizzle: adapter.drizzle, raw: postgresHistory })

  if (!history.rows[0]?.exists) {
    return 'missing'
  }

  const { rows } = await adapter.drizzle.execute<{ name: string; batch: number }>(sql`
    SELECT "name", "batch" FROM "payload_migrations"
  `)

  const entries = rows.map(({ name, batch }) => JSON.stringify([name, Number(batch)]))

  return JSON.stringify(entries.sort())
}

async function refreshMigrations(
  adapter: PostgresAdapter
): ReturnType<PostgresAdapter['migrateRefresh']> {
  await assertMigration(adapter)

  const { payload } = adapter
  const { existingMigrations } = await getMigrations({ payload })

  if (!existingMigrations.length) {
    return adapter.migrateReset()
  }

  const migrations = await readMigrationFiles({ payload })
  const files = new Map(migrations.map((migration) => [migration.name, migration]))

  for (const { name } of existingMigrations) {
    if (typeof files.get(name)?.down !== 'function') {
      throw new Error(`Cannot refresh migrations without a down function for "${name}"`)
    }
  }

  if (migrations.some(({ up }) => typeof up !== 'function')) {
    throw new Error('migrate:refresh requires valid migration files to rebuild the schema')
  }

  await adapter.migrateReset()
  const result = await adapter.migrate({ migrations })

  if (typeof result === 'object' && result !== null) {
    Object.assign(result, {
      rolledBack: existingMigrations.map(({ name }) => name).reverse(),
    })
  }

  return result
}

function migrationFiles(directory: string): Map<string, bigint> {
  const files = new Map<string, bigint>()

  if (!existsSync(directory)) {
    return files
  }

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !filePattern.test(entry.name)) {
      continue
    }

    const file = join(directory, entry.name)
    const stats = statSync(file, { bigint: true, throwIfNoEntry: false })

    if (stats) {
      files.set(file, stats.mtimeNs)
    }
  }

  return files
}

function bindRollbackSQL(session: Session, failures: WeakMap<Session, unknown>): void {
  const { db } = session
  const execute = db.execute.bind(db)

  db.execute = <Row extends Record<string, unknown>>(query: string | SQLWrapper) => {
    return (async () => {
      try {
        const text = getText(query)

        const removal = text && planRemoval(text)

        if (removal) {
          return await remove(removal, (query) => execute<Row>(query))
        }

        const rewritten = text && inlineKeys(text)

        return await execute<Row>(rewritten && rewritten !== text ? sql.raw(rewritten) : query)
      } catch (error) {
        if (!failures.has(session)) {
          failures.set(session, error)
        }

        throw error
      }
    })() as unknown as ReturnType<typeof execute<Row>>
  }
}

function getText(query: string | SQLWrapper): string | undefined {
  if (typeof query === 'string') {
    return query
  }

  const chunks = query.getSQL().queryChunks

  if (chunks.every((chunk) => is(chunk, StringChunk))) {
    return chunks.flatMap((chunk) => chunk.value).join('')
  }
}
