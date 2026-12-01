import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import {
  MigrationHistoryMismatchError,
  sql,
  wrapDatabase,
  type DatabaseWrapper,
  type RootDatabaseWrapper,
} from "../src/index.js";

describe("DatabaseWrapper migration system", () => {
  const instanceId = `test-migrations-${Date.now()}`;
  const baseUrl = `http://example.com/test`;
  const urlWithInstance = (path: string) => `${baseUrl}${path}?instanceId=${instanceId}`;

  test("applies initial migrations and creates schema_version metadata", async () => {
    const response = await SELF.fetch(urlWithInstance("/migration-version"));

    expect(response.status).toBe(200);
    const result: { value: number } = await response.json();

    // Schema version should be 2 (we have 2 migrations in test-durable-object.ts)
    expect(result.value).toBe(2);
  });

  test("migrations create expected tables", async () => {
    // Insert a user to verify the users table exists (created in migration 1)
    const userResponse = await SELF.fetch(urlWithInstance("/run"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "test-user",
        name: "Test User",
        email: "test@example.com",
      }),
    });

    expect(userResponse.status).toBe(200);
    const userResult: { rowsRead: number; rowsWritten: number } = await userResponse.json();
    expect(userResult.rowsWritten).toBe(3); // 3 rows written (based on Cloudflare SqlStorage behavior)
  });

  test("second migration creates posts table", async () => {
    // First, create a user
    await SELF.fetch(urlWithInstance("/run"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "user1",
        name: "Alice",
        email: "alice@example.com",
      }),
    });

    // The posts table should exist (created in migration 2)
    // We can't directly test the table existence via the test endpoints,
    // but we verified the migration version is 2, which means both migrations ran
    const versionResponse = await SELF.fetch(urlWithInstance("/migration-version"));
    const version: { value: number } = await versionResponse.json();
    expect(version.value).toBe(2);
  });

  test("migrations are idempotent - running twice doesn't break", async () => {
    // The migrations have already been applied in the constructor
    // Let's verify the database still works correctly
    await SELF.fetch(urlWithInstance("/cleanup"));

    // Insert a user
    const response = await SELF.fetch(urlWithInstance("/query-one"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "user1",
        name: "Alice",
        email: "alice@example.com",
      }),
    });

    expect(response.status).toBe(200);
    const user = await response.json();
    expect(user).toMatchObject({
      id: "user1",
      name: "Alice",
      email: "alice@example.com",
    });
  });

  test("schema version is stored in metadata table", async () => {
    const response = await SELF.fetch(urlWithInstance("/migration-version"));

    expect(response.status).toBe(200);
    const result: { value: number } = await response.json();

    // Verify the metadata table exists and has the schema_version key
    expect(result).toHaveProperty("value");
    expect(typeof result.value).toBe("number");
    expect(result.value).toBeGreaterThan(0);
  });
});

describe("migration history", () => {
  const first = {
    name: "Create a",
    migrate: (db: DatabaseWrapper) => db.run(sql`CREATE TABLE a (x)`),
  };
  const second = {
    name: "Create b",
    migrate: (db: DatabaseWrapper) => db.run(sql`CREATE TABLE b (x)`),
  };
  const third = {
    name: "Create c",
    migrate: (db: DatabaseWrapper) => db.run(sql`CREATE TABLE c (x)`),
  };

  // A fresh object of its own, whose metadata the constructor's migrations already wrote: the
  // tests below run their own list on a database cleared of it.
  async function runOnEmptyDatabase<T>(fn: (db: RootDatabaseWrapper) => Promise<T>): Promise<T> {
    const stub = env.TEST_DURABLE_OBJECT.get(
      env.TEST_DURABLE_OBJECT.idFromName(`history-${crypto.randomUUID()}`),
    );
    return runInDurableObject(stub, async (_instance, state) => {
      for (const { name } of state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%'",
        )
        .toArray()) {
        state.storage.sql.exec(`DROP TABLE "${name}"`);
      }
      return fn(wrapDatabase(state.storage));
    });
  }

  function appliedNames(db: RootDatabaseWrapper): unknown {
    const row = db.queryNoneOrOne<{ value: string }>(
      sql`SELECT value FROM metadata WHERE key = 'schema_migration_names'`,
    );
    return row ? JSON.parse(row.value) : null;
  }

  test("records the name of each applied migration", async () => {
    const names = await runOnEmptyDatabase(async (db) => {
      await db.migrate([first, second]);
      return appliedNames(db);
    });
    expect(names).toEqual(["Create a", "Create b"]);
  });

  test("applies appended migrations when the applied ones still head the list", async () => {
    const names = await runOnEmptyDatabase(async (db) => {
      await db.migrate([first]);
      await db.migrate([first, second, third]);
      return appliedNames(db);
    });
    expect(names).toEqual(["Create a", "Create b", "Create c"]);
  });

  test("refuses a list whose applied entries were renamed, reordered or replaced", async () => {
    const outcome = await runOnEmptyDatabase(async (db) => {
      await db.migrate([first, second]);
      let error: unknown = null;
      try {
        await db.migrate([first, third, second]);
      } catch (e) {
        error = e;
      }
      return {
        error:
          error instanceof MigrationHistoryMismatchError
            ? {
                version: error.version,
                appliedName: error.appliedName,
                listedName: error.listedName,
              }
            : String(error),
        tableC: db.queryNoneOrOne(sql`SELECT name FROM sqlite_master WHERE name = 'c'`),
        version: db.queryOne<{ value: number }>(
          sql`SELECT value FROM metadata WHERE key = 'schema_version'`,
        ).value,
      };
    });
    expect(outcome).toEqual({
      error: { version: 2, appliedName: "Create b", listedName: "Create c" },
      tableC: null,
      version: 2,
    });
  });

  test("checks a shorter list as far as it goes, and applies nothing (a rollback)", async () => {
    const outcome = await runOnEmptyDatabase(async (db) => {
      await db.migrate([first, second]);
      await db.migrate([first]);
      let error: unknown = null;
      try {
        await db.migrate([second]);
      } catch (e) {
        error = e;
      }
      return {
        names: appliedNames(db),
        refused: error instanceof MigrationHistoryMismatchError ? error.version : String(error),
      };
    });
    expect(outcome).toEqual({ names: ["Create a", "Create b"], refused: 1 });
  });

  test("records a legacy database's names only once the list covers its applied version", async () => {
    const names = await runOnEmptyDatabase(async (db) => {
      await db.migrate([first, second]);
      db.run(sql`DELETE FROM metadata WHERE key = 'schema_migration_names'`);
      await db.migrate([first]);
      const afterShorterList = appliedNames(db);
      await db.migrate([first]);
      await db.migrate([first, second, third]);
      return { afterShorterList, final: appliedNames(db) };
    });
    expect(names).toEqual({ afterShorterList: null, final: ["Create a", "Create b", "Create c"] });
  });

  test("records the names of migrations an older release applied after the recorded ones", async () => {
    const outcome = await runOnEmptyDatabase(async (db) => {
      await db.migrate([first]);
      // An older release, which records no names, applies the second migration.
      db.run(sql`CREATE TABLE b (x)`);
      db.run(sql`UPDATE metadata SET value = 2 WHERE key = 'schema_version'`);
      await db.migrate([first, second]);
      const recorded = appliedNames(db);
      db.run(sql`UPDATE metadata SET value = '["Create a"]' WHERE key = 'schema_migration_names'`);
      let error: unknown = null;
      try {
        await db.migrate([third, second]);
      } catch (e) {
        error = e;
      }
      return {
        recorded,
        refused: error instanceof MigrationHistoryMismatchError ? error.version : String(error),
      };
    });
    expect(outcome).toEqual({ recorded: ["Create a", "Create b"], refused: 1 });
  });

  test("refuses stored names that are malformed or outnumber the applied version", async () => {
    const errors = await runOnEmptyDatabase(async (db) => {
      await db.migrate([first, second]);
      const outcomes: string[] = [];
      for (const value of ["not json", '{"a":1}', "[1]", '["Create a","Create b","Create c"]']) {
        db.run(sql`UPDATE metadata SET value = ${value} WHERE key = 'schema_migration_names'`);
        try {
          await db.migrate([first, second]);
          outcomes.push("applied");
        } catch (e) {
          outcomes.push(e instanceof Error ? `${e.constructor.name}: ${e.message}` : String(e));
        }
      }
      return outcomes;
    });
    expect(errors).toEqual([
      "Error: Invalid schema_migration_names: not json",
      'Error: Invalid schema_migration_names: {"a":1}',
      "Error: Invalid schema_migration_names: [1]",
      "Error: Invalid schema_migration_names: 3 names recorded for schema_version 2",
    ]);
  });

  test("runs no beforeMigration for a list shorter than what was applied", async () => {
    const calls = await runOnEmptyDatabase(async (db) => {
      await db.migrate([first, second]);
      const seen: number[] = [];
      await db.migrate([first], { beforeMigration: (pending) => seen.push(pending.length) });
      return seen;
    });
    expect(calls).toEqual([]);
  });

  test("trusts and records the applied entries of a database migrated before names were kept", async () => {
    const names = await runOnEmptyDatabase(async (db) => {
      await db.migrate([first, second]);
      db.run(sql`DELETE FROM metadata WHERE key = 'schema_migration_names'`);
      await db.migrate([first, second, third]);
      return appliedNames(db);
    });
    expect(names).toEqual(["Create a", "Create b", "Create c"]);
  });
});
