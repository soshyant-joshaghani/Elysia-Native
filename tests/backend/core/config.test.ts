import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { loadConfig, loadEnv, parseEnvFile, validateConfig } from '../../../backend/src/app/config';

const REAL = {
	SECRET_KEY: 'a-real-secret-of-at-least-32-characters',
	FIRST_SUPERUSER_PASSWORD: 'a-real-password'
};

describe('config', () => {
	test('defaults match the contract', () => {
		const c = loadConfig({});
		expect(c.apiV1Str).toBe('/api/v1');
		expect(c.appPort).toBe(8000);
		expect(c.appHost).toBe('0.0.0.0');
		expect(c.accessTokenExpireMinutes).toBe(11520);
		expect(c.frontendHost).toBe('http://dashboard.localhost');
		expect(c.redisUrl).toBe('redis://localhost:6379/0');
		expect(c.postgresMaxPoolSize).toBe(20);
		expect(c.postgresCommandTimeout).toBe(60);
	});

	test('an unset ENVIRONMENT is production, which refuses the defaults', () => {
		expect(loadConfig({}).environment).toBe('production');
		expect(() => validateConfig(loadConfig({}))).toThrow(/SECRET_KEY/);
	});

	test('the pool size and the statement timeout can be set (0 for none)', () => {
		const c = loadConfig({ POSTGRES_MAX_POOL_SIZE: '5', POSTGRES_COMMAND_TIMEOUT: '0' });
		expect(c.postgresMaxPoolSize).toBe(5);
		expect(c.postgresCommandTimeout).toBe(0);
	});

	test('the API docs are served in local, elsewhere only with EXPOSE_API_DOCS=true', () => {
		expect(loadConfig({ ENVIRONMENT: 'local' }).apiDocs).toBe(true);
		expect(loadConfig({}).apiDocs).toBe(false);
		expect(loadConfig({ ENVIRONMENT: 'staging', EXPOSE_API_DOCS: 'false' }).apiDocs).toBe(false);
		expect(loadConfig({ EXPOSE_API_DOCS: 'true' }).apiDocs).toBe(true);
	});

	test('cors origins are BACKEND_CORS_ORIGINS plus FRONTEND_HOST', () => {
		const c = loadConfig({ BACKEND_CORS_ORIGINS: 'http://a.test/, http://b.test', FRONTEND_HOST: 'http://dash.test' });
		expect(c.corsOrigins).toEqual(['http://a.test', 'http://b.test', 'http://dash.test']);
	});

	test('database and redis urls are built from the Fast names', () => {
		const c = loadConfig({
			POSTGRES_SERVER: 'db',
			POSTGRES_PORT: '5433',
			POSTGRES_USER: 'u',
			POSTGRES_PASSWORD: 'p@ss',
			POSTGRES_DB: 'app',
			REDIS_HOST: 'cache',
			REDIS_PORT: '6380',
			REDIS_DB: '2',
			REDIS_PASSWORD: 'r/s'
		});
		expect(c.databaseUrl).toBe('postgresql://u:p%40ss@db:5433/app');
		expect(c.redisUrl).toBe('redis://:r%2Fs@cache:6380/2');
	});

	test.each(['changethis', 'change-me', 'local-dev-only-replace-with-secrets-token-urlsafe-32', 'x'.repeat(31)])(
		'SECRET_KEY %s is refused outside local',
		(SECRET_KEY) => {
			for (const ENVIRONMENT of ['staging', 'production']) {
				expect(() => validateConfig(loadConfig({ ...REAL, ENVIRONMENT, SECRET_KEY }))).toThrow(/SECRET_KEY/);
			}
			expect(() => validateConfig(loadConfig({ ENVIRONMENT: 'local', SECRET_KEY }))).not.toThrow();
		}
	);

	test.each(['changethis', 'change-me', 'Admin@1234'])(
		'the superuser password %s is refused outside local',
		(FIRST_SUPERUSER_PASSWORD) => {
			expect(() => validateConfig(loadConfig({ ...REAL, FIRST_SUPERUSER_PASSWORD }))).toThrow(/FIRST_SUPERUSER_PASSWORD/);
			expect(() => validateConfig(loadConfig({ ENVIRONMENT: 'local', FIRST_SUPERUSER_PASSWORD }))).not.toThrow();
		}
	);

	test('real secrets are accepted; an unknown ENVIRONMENT is not', () => {
		expect(() => validateConfig(loadConfig(REAL))).not.toThrow();
		expect(() => loadConfig({ ENVIRONMENT: 'nope' })).toThrow();
	});

	test('.env is looked up in ., .. and ../.. and real env variables win', () => {
		const root = mkdtempSync(join(tmpdir(), 'elysia-env-'));
		try {
			writeFileSync(join(root, '.env'), 'SECRET_KEY=from-file\nPOSTGRES_DB="quoted"\n# comment\nAPP_PORT=9000 # trailing\n');
			const deep = join(root, 'a', 'b');
			mkdirSync(deep, { recursive: true });
			const env = loadEnv({ SECRET_KEY: 'from-env', EMPTY: '' }, deep);
			expect(env.SECRET_KEY).toBe('from-env');
			expect(env.POSTGRES_DB).toBe('quoted');
			expect(env.APP_PORT).toBe('9000');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
		expect(parseEnvFile('export A=1\n\nB = two')).toEqual({ A: '1', B: 'two' });
	});
});
