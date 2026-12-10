import type { PGlite } from '../../backend/test-support/deps';
import type { MigrationSession } from '../../backend/src/db/migrate';

type Client = InstanceType<typeof PGlite>;

/** A PGlite database as the session the migration runner works on. */
export function migrationSession(client: Client): MigrationSession {
	return {
		query: async (statement, params) => (await client.query<Record<string, unknown>>(statement, params)).rows,
		exec: (script) => client.exec(script)
	};
}
