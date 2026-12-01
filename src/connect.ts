import { type Migration } from 'payload'
import { type PostgresAdapter } from '@payloadcms/db-postgres'
import { type Client, Pool, type PoolConfig } from '@surrealdb/pg'
import { drizzle } from 'drizzle-orm/node-postgres'

import { bindQueries } from './compat.js'
import { assertGuardName, assertMigration } from './guard.js'
import { bindDatabase, startupMigrate } from './migrations.js'
import { bindRelations } from './relations.js'
import { migrationPool } from './rpc.js'

export function bindConnection(adapter: PostgresAdapter, poolOptions: PoolConfig): void {
  const destroyAdapter = adapter.destroy?.bind(adapter)

  let pool: Pool | undefined
  let connecting: Promise<void> | undefined
  let destroying: Promise<void> | undefined
  let failed = false

  adapter.connect = ({ hotReload } = { hotReload: false }) => {
    if (destroying) {
      return Promise.reject(new Error('Cannot connect while destroying the adapter'))
    }

    if (!connecting) {
      if (failed) {
        resetInitializing()
        failed = false
      }

      connecting = connect(hotReload).finally(() => {
        connecting = undefined
      })
    }

    return connecting
  }

  adapter.destroy = () => {
    destroying ??= (async () => {
      await connecting?.catch(() => undefined)

      const activePool = pool
      pool = undefined

      try {
        await activePool?.end()
      } finally {
        Reflect.deleteProperty(adapter, 'pool')
        Reflect.deleteProperty(adapter, 'drizzle')
        await destroyAdapter?.()
      }
    })().finally(() => {
      destroying = undefined
      failed = false
    })

    return destroying
  }

  function resetInitializing(): void {
    const ready = Promise.withResolvers<void>()

    adapter.initializing = ready.promise
    adapter.resolveInitializing = ready.resolve
    adapter.rejectInitializing = ready.reject
  }

  async function connect(hotReload: boolean): Promise<void> {
    let activePool: Pool | undefined
    let initialized = Boolean(pool)
    let stage = 'connection'

    try {
      activePool = pool ?? new Pool(migrationPool(poolOptions))

      if (!pool) {
        bindQueries(activePool)

        activePool.on('connect', (client: Client) => bindQueries(client))

        const client = await activePool.connect()

        try {
          await client.query('SELECT 1 AS payload_surrealdb')
        } finally {
          client.release()
        }

        pool = activePool
      }

      stage = 'schema initialization'

      const client = activePool as unknown as PostgresAdapter['pool']

      const database = drizzle({
        client,
        logger: adapter.logger ?? false,
        schema: adapter.schema,
      })

      bindRelations(database, adapter.schema)

      adapter.pool = client
      adapter.drizzle = database

      bindDatabase(adapter)

      stage = 'migration guard verification'

      assertGuardName(adapter)

      if (process.env.PAYLOAD_MIGRATING !== 'true') {
        await assertMigration(adapter)
      }

      adapter.resolveInitializing()

      initialized = true

      stage = 'startup migrations'

      if (!hotReload && process.env.PAYLOAD_MIGRATING !== 'true') {
        if (process.env.NODE_ENV === 'production') {
          if (adapter.prodMigrations) {
            await adapter.migrate({ migrations: adapter.prodMigrations as unknown as Migration[] })
          }
        } else if (adapter.push !== false) {
          await startupMigrate(adapter)
        }
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error))

      failed = true
      pool = undefined

      Reflect.deleteProperty(adapter, 'pool')
      Reflect.deleteProperty(adapter, 'drizzle')

      if (initialized) {
        resetInitializing()
      }

      void adapter.initializing.catch(() => undefined)
      adapter.rejectInitializing()

      await activePool?.end().catch(() => undefined)

      adapter.payload.logger.error({
        msg: `SurrealDB ${stage} failed. A subsequent connect call can retry initialization.`,
      })

      throw failure
    }
  }
}
