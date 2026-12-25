import type { QueryConfig, QueryResult, QueryResultRow } from 'pg'

export interface PgClient {
  query<Row extends QueryResultRow = QueryResultRow>(query: string | QueryConfig, values?: unknown[]): Promise<QueryResult<Row>>
}
