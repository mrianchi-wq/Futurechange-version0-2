import assert from "node:assert/strict";
import test from "node:test";
import type { Pool, PoolClient } from "pg";
import { withUserTransaction } from "../src/tenant-context.js";

const USER_ID = "00000000-0000-4000-8000-000000000001";

function poolStub() {
  const statements: Array<{ sql: string; params?: unknown[] }> = [];
  let released = false;
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      statements.push({ sql, params });
      return { rows: [], rowCount: 1 };
    },
    release: () => { released = true; }
  } as unknown as PoolClient;
  const pool = { connect: async () => client } as unknown as Pool;
  return { pool, statements, isReleased: () => released };
}

test("tenant transaction sets authenticated user context locally and commits", async () => {
  const stub = poolStub();
  const result = await withUserTransaction(stub.pool, USER_ID, async client => {
    await client.query("SELECT * FROM workspaces");
    return "completed";
  });

  assert.equal(result, "completed");
  assert.equal(stub.statements[0].sql, "BEGIN");
  assert.match(stub.statements[1].sql, /set_config\('app.current_user_id', \$1, true\)/);
  assert.deepEqual(stub.statements[1].params, [USER_ID]);
  assert.equal(stub.statements.at(-1)?.sql, "COMMIT");
  assert.equal(stub.isReleased(), true);
});

test("tenant transaction rolls back and releases the client when work fails", async () => {
  const stub = poolStub();
  await assert.rejects(
    withUserTransaction(stub.pool, USER_ID, async () => {
      throw new Error("operation failed");
    }),
    /operation failed/
  );
  assert.equal(stub.statements.at(-1)?.sql, "ROLLBACK");
  assert.equal(stub.isReleased(), true);
});

test("tenant transaction rejects invalid user IDs before acquiring a client", async () => {
  let acquired = false;
  const pool = {
    connect: async () => { acquired = true; throw new Error("must not connect"); }
  } as unknown as Pool;
  await assert.rejects(
    withUserTransaction(pool, "not-a-uuid", async () => undefined),
    /valid authenticated user ID/
  );
  assert.equal(acquired, false);
});
