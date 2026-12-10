# Database

PostgreSQL 18. The schema is the one Fast's Alembic creates (`"user"` and `note`), so one database works under any FoxG backend.

Drizzle tables are in `backend/src/db/schema/`.

## Migrations

SQL files in `backend/drizzle/`, applied in name order when the API starts (`backend/src/db/migrate.ts`; `bun run db:migrate` does only that).

- Each file runs once, in its own transaction, under an advisory lock, so two instances cannot migrate at the same time.
- Its SHA-256 is kept in the `schema_migrations` table. **Do not edit a file that has run:** outside `ENVIRONMENT=local` the API then refuses to start; locally it warns and carries on. Put the change in a new file.

Every statement is `IF NOT EXISTS`, so the API can start against a database Fast already built. `bun run db:generate` writes plain `CREATE` statements; add the guards by hand.

## Connections

Each process keeps at most `POSTGRES_MAX_POOL_SIZE` connections (20). PostgreSQL cancels a statement that runs longer than `POSTGRES_COMMAND_TIMEOUT` seconds (60; `0` for never). Migrations run without that limit.

## Looking at the data

In development, Adminer is at http://adminer.localhost: server `db`, port 5432, credentials from `.env`. From the host or an IDE use `localhost:5432`. For production see [deployment](deployment.md#database-console).

After a Postgres volume change: `dev purge infra`, then `dev run infra`.

## Postgres 18 volumes

Postgres 18 declares `VOLUME /var/lib/postgresql`. Compose mounts `db-data` at that path and sets `PGDATA` to `/var/lib/postgresql/18/docker`. Redis uses `redis-data:/data`. Mounting `/var/lib/postgresql/data` instead leaves an anonymous hex volume.
