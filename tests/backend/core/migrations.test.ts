import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import { PGlite } from '../../../backend/test-support/deps';
import { applyMigrations, checksum, migrationsFolder } from '../../../backend/src/db/migrate';
import { migrationSession } from '../pglite';

// PGlite start-up is slower than the 5s default.
setDefaultTimeout(60_000);

describe('migrations', () => {
	test('the SQL is IF NOT EXISTS safe and builds the contract schema', async () => {
		const sql = readFileSync(join(migrationsFolder(), '0000_init.sql'), 'utf8');
		const statements = sql.split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean);
		const pg = new PGlite();
		for (let run = 0; run < 2; run++) for (const statement of statements) await pg.exec(statement);

		const columns = await pg.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string; character_maximum_length: number | null }>(
			`select table_name, column_name, data_type, is_nullable, character_maximum_length
			   from information_schema.columns where table_schema = 'public' order by table_name, ordinal_position`
		);
		const shape = columns.rows.map((c) => `${c.table_name}.${c.column_name}:${c.data_type}${c.character_maximum_length ? `(${c.character_maximum_length})` : ''}${c.is_nullable === 'YES' ? '?' : ''}`);
		expect(shape).toEqual([
			'note.id:uuid',
			'note.title:character varying(255)',
			'note.content:character varying(10000)',
			'note.owner_id:uuid',
			'note.created_at:timestamp with time zone',
			'note.updated_at:timestamp with time zone',
			'user.id:uuid',
			'user.email:character varying(255)',
			'user.is_active:boolean',
			'user.is_superuser:boolean',
			'user.full_name:character varying(255)?',
			'user.hashed_password:character varying'
		]);
		const indexes = await pg.query<{ indexname: string }>(`select indexname from pg_indexes where schemaname = 'public' order by indexname`);
		expect(indexes.rows.map((r) => r.indexname)).toEqual(['ix_note_owner_id', 'ix_user_email', 'note_pkey', 'user_pkey']);
		const fk = await pg.query(`select 1 from information_schema.table_constraints where constraint_type = 'FOREIGN KEY' and table_name = 'note'`);
		expect(fk.rows).toHaveLength(1);
	});
});

describe('migration runner', () => {
	let folder: string;
	let client: InstanceType<typeof PGlite>;
	let logs: string[];

	const migrate = (isLocal = false) => applyMigrations(migrationSession(client), folder, isLocal);
	const write = (name: string, script: string) => writeFileSync(join(folder, name), script);
	const recorded = async () =>
		(await client.query<{ name: string; checksum: string }>(`select name, checksum from schema_migrations order by name`)).rows;
	const exists = async (table: string) =>
		(await client.query<{ found: boolean }>(`select to_regclass($1) is not null as found`, [table])).rows[0]!.found;

	beforeEach(() => {
		folder = mkdtempSync(join(tmpdir(), 'elysia-migrations-'));
		client = new PGlite();
		logs = [];
		spyOn(console, 'log').mockImplementation((line: string) => void logs.push(String(line)));
	});

	afterEach(async () => {
		(console.log as unknown as { mockRestore(): void }).mockRestore();
		await client.close();
		rmSync(folder, { recursive: true, force: true });
	});

	test('checksums ignore a BOM and the kind of line ending', () => {
		const sha = createHash('sha256').update('a\nb\nc\n').digest('hex');
		expect(checksum('a\nb\nc\n')).toBe(sha);
		expect(checksum('\uFEFFa\r\nb\rc\r\n')).toBe(sha);
		expect(checksum('a\nb\nc')).not.toBe(sha);
	});

	test('applies each file once, in name order, and records its checksum', async () => {
		write('0001_more.sql', 'ALTER TABLE thing ADD COLUMN size int;');
		write('0000_init.sql', '\uFEFFCREATE TABLE thing (id int);\r\n--> statement-breakpoint\r\nCREATE TABLE other (id int);\r\n');
		await migrate();
		await migrate();
		expect(await recorded()).toEqual([
			{ name: '0000_init.sql', checksum: checksum('CREATE TABLE thing (id int);\n--> statement-breakpoint\nCREATE TABLE other (id int);\n') },
			{ name: '0001_more.sql', checksum: checksum('ALTER TABLE thing ADD COLUMN size int;') }
		]);
		expect(logs.filter((line) => line.includes('applying migration'))).toHaveLength(2);
	});

	test('runs each file in its own transaction: a failure keeps the earlier ones and nothing of its own', async () => {
		write('0000_good.sql', 'CREATE TABLE good (id int);');
		write('0001_bad.sql', 'CREATE TABLE half (id int); SELECT * FROM no_such_table;');
		await expect(migrate()).rejects.toThrow(/migration 0001_bad\.sql failed/);
		expect(await exists('good')).toBe(true);
		expect(await exists('half')).toBe(false);
		expect((await recorded()).map((row) => row.name)).toEqual(['0000_good.sql']);
	});

	test('refuses a file edited after it ran, before running anything new', async () => {
		write('0000_init.sql', 'CREATE TABLE thing (id int);');
		await migrate();
		write('0000_init.sql', 'CREATE TABLE thing (id int, size int);');
		write('0001_next.sql', 'CREATE TABLE next (id int);');
		await expect(migrate()).rejects.toThrow(/edited after it ran: 0000_init\.sql/);
		expect(await exists('next')).toBe(false);
	});

	test('only warns about an edited file in local, and does not run it again', async () => {
		write('0000_init.sql', 'CREATE TABLE thing (id int);');
		await migrate(true);
		write('0000_init.sql', 'CREATE TABLE edited (id int);');
		write('0001_next.sql', 'CREATE TABLE next (id int);');
		await migrate(true);
		expect(logs.some((line) => line.includes('edited after it ran: 0000_init.sql'))).toBe(true);
		expect(await exists('edited')).toBe(false);
		expect(await exists('next')).toBe(true);
	});

	test('warns when an applied file is gone', async () => {
		write('0000_init.sql', 'CREATE TABLE thing (id int);');
		await migrate();
		unlinkSync(join(folder, '0000_init.sql'));
		await migrate();
		expect(logs.some((line) => line.includes('0000_init.sql ran on this database but its file is gone'))).toBe(true);
	});
});
