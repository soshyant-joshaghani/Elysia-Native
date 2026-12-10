import { SQL } from 'bun';
import { drizzle } from 'drizzle-orm/bun-sql';
import type { BunSQLDatabase } from 'drizzle-orm/bun-sql';
import type { AppConfig } from '../app/config';
import * as schema from './schema/index';

export type Database = BunSQLDatabase<typeof schema>;

export function createDatabase(
	config: Pick<AppConfig, 'databaseUrl' | 'postgresMaxPoolSize' | 'postgresCommandTimeout'>
): Database {
	const client = new SQL({
		url: config.databaseUrl,
		max: config.postgresMaxPoolSize,
		// A query that never ends would keep its connection until the pool has none left.
		connection: { statement_timeout: config.postgresCommandTimeout * 1000 }
	});
	return drizzle({ client, schema });
}
