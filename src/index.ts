export type { PostgresAdapter as SurrealDBAdapter } from '@payloadcms/db-postgres'
export {
  geometryColumn,
  sql,
} from '@payloadcms/db-postgres'

export { surrealdbAdapter } from './adapter.js'
export type {
  GeneratedDatabaseSchema,
  MigrateDownArgs,
  MigrateUpArgs,
  SurrealDBAdapterArgs,
} from './types.js'
