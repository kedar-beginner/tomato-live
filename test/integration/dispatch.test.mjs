import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./order-fixture.mjs";
import { transaction } from "../../dist/database/transaction.js";
import { dispatchOne } from "../../dist/modules/dispatch.js";

async function setup(t) {
    const ctx = await fixture(t);
    const {
        pool,
        riders: [a, b],
        restaurants: [shop],
        customers: [buyer],
    } = ctx;
    // Keep both the queue and search radius isolated from other integration tests.
    await pool.query(
        "UPDATE actors SET home=ST_SetSRID(ST_MakePoint(-33,32),4326)::geography WHERE id=$1",
        [shop.id],
    );
    for (const [rider, lat] of [
        [a, 32.001],
        [b, 32.003],
    ]) {
        await pool.query(
            "UPDATE positions SET point=ST_SetSRID(ST_MakePoint(-33,$2),4326)::geography WHERE rider_id=$1",
            [rider.id, lat],
        );
    }
    async function ready(key = "first") {
        const { id } = (await ctx.create(buyer, {}, key)).json();
        await ctx.pay(id);
        for (const status of ["ACCEPTED", "READY"])
            assert.equal((await ctx.change(id, shop, status)).statusCode, 200);
        return id;
    }
    const run = (db) => dispatchOne(db, 500, shop.id);
    const tick = () => transaction(pool, run);
    const wake = (id) =>
        pool.query("UPDATE jobs SET due_at=clock_timestamp() WHERE order_id=$1", [id]);
    const offers = async (id) =>
        (await pool.query("SELECT * FROM offers WHERE order_id=$1 ORDER BY created_at", [id])).rows;
    return { pool, a, b, ready, run, tick, wake, offers };
}

test("20 concurrent claims create one nearest offer with a durable 30 second deadline", async (t) => {
    const { pool, a, ready, tick, wake, offers } = await setup(t);
    const id = await ready();
    const results = await Promise.all(Array.from({ length: 20 }, tick));
    assert.equal(results.filter(Boolean).length, 1);
    const [first] = await offers(id);
    assert.equal(first.rider_id, a.id);
    const timer = await pool.query(
        `SELECT j.due_at=f.expires_at AS exact,
 abs(extract(epoch FROM (f.expires_at-f.created_at))-30)<0.1 AS duration
 FROM jobs j JOIN offers f USING(order_id) WHERE j.order_id=$1`,
        [id],
    );
    assert.deepEqual(timer.rows, [{ exact: true, duration: true }]);
    await wake(id);
    await tick();
    assert.deepEqual(await offers(id), [first]);
});

test("expiry sends the next offer to a different rider and records history once", async (t) => {
    const { pool, a, b, ready, tick, wake, offers } = await setup(t);
    const id = await ready();
    await tick();
    await pool.query(
        "UPDATE offers SET expires_at=clock_timestamp()-interval '1 second' WHERE order_id=$1",
        [id],
    );
    await wake(id);
    await tick();
    assert.deepEqual(
        (await offers(id)).map((o) => [o.rider_id, o.state]),
        [
            [a.id, "EXPIRED"],
            [b.id, "PENDING"],
        ],
    );
    const history = await pool.query(
        "SELECT kind FROM order_events WHERE order_id=$1 AND kind LIKE 'OFFER%' ORDER BY id",
        [id],
    );
    assert.deepEqual(
        history.rows.map((r) => r.kind),
        ["OFFER_CREATED", "OFFER_EXPIRED", "OFFER_CREATED"],
    );
});

test("eight orders competing for two slots never exceed capacity", async (t) => {
    const { pool, a, b, ready, tick } = await setup(t);
    const ids = [];
    for (let i = 0; i < 8; i++) ids.push(await ready(String(i)));
    await Promise.all(ids.map(() => tick()));
    const result = await pool.query(
        "SELECT rider_id,order_id FROM offers WHERE order_id=ANY($1::uuid[])",
        [ids],
    );
    assert.equal(result.rowCount, 2);
    assert.equal(new Set(result.rows.map((o) => o.order_id)).size, 2);
    assert.deepEqual(result.rows.map((o) => o.rider_id).sort(), [a.id, b.id].sort());
});

test("offline fleet retries later and a returning rider receives the order", async (t) => {
    const { pool, a, b, ready, tick, wake, offers } = await setup(t);
    const id = await ready();
    await pool.query(
        "UPDATE positions SET seen_at=clock_timestamp()-interval '2 minutes' WHERE rider_id IN ($1,$2)",
        [a.id, b.id],
    );
    assert.equal(await tick(), true);
    assert.deepEqual(await offers(id), []);
    const job = await pool.query(
        "SELECT attempts,due_at>clock_timestamp() AS waiting FROM jobs WHERE order_id=$1",
        [id],
    );
    assert.deepEqual(job.rows, [{ attempts: 1, waiting: true }]);
    await pool.query("UPDATE positions SET seen_at=clock_timestamp() WHERE rider_id=$1", [a.id]);
    await wake(id);
    await tick();
    assert.equal((await offers(id))[0].rider_id, a.id);
});

test("disconnect before commit rolls back the offer and allows another worker to recover", async (t) => {
    const { pool, ready, run, tick, offers } = await setup(t);
    const id = await ready();
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        assert.equal(await run(client), true);
        assert.equal(await tick(), false);
    } finally {
        client.release(true);
    }
    assert.deepEqual(await offers(id), []);
    for (let i = 0; i < 20; i++) {
        if (await tick()) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal((await offers(id)).length, 1);
    const events = await pool.query(
        "SELECT id FROM order_events WHERE order_id=$1 AND kind='OFFER_CREATED'",
        [id],
    );
    assert.equal(events.rowCount, 1);
});

test("stale jobs are removed after assignment without generating another offer", async (t) => {
    const { pool, ready, tick, wake, offers } = await setup(t);
    const id = await ready();
    await tick();
    await pool.query("UPDATE offers SET state='ASSIGNED' WHERE order_id=$1", [id]);
    await wake(id);
    await tick();
    assert.equal((await pool.query("SELECT 1 FROM jobs WHERE order_id=$1", [id])).rowCount, 0);
    assert.deepEqual(
        (await offers(id)).map((o) => o.state),
        ["ASSIGNED"],
    );
});

test("a stale slot candidate is rematched in the same claim without a duplicate event", async (t) => {
    const { pool, a, b, ready, run, offers } = await setup(t);
    const target = await ready("target");
    const competitor = await ready("competitor");
    await pool.query(
        "UPDATE jobs SET due_at=clock_timestamp()+interval '1 minute' WHERE order_id=$1",
        [competitor],
    );
    let injected = false;
    await transaction(pool, async (db) => {
        // Force the stale candidate that a concurrent commit between snapshot and
        // row lock can produce. Keep the real unique indexes and reservation SQL.
        const interleaved = {
            async query(sql, args) {
                if (!injected && sql.includes("FOR UPDATE OF s SKIP LOCKED")) {
                    const candidate = await pool.query(sql, args);
                    assert.equal(candidate.rows[0].rider_id, a.id);
                    await pool.query(
                        "INSERT INTO offers(order_id,rider_id,slot_no) VALUES ($1,$2,1)",
                        [competitor, a.id],
                    );
                    injected = true;
                    return candidate;
                }
                return db.query(sql, args);
            },
        };
        assert.equal(await run(interleaved), true);
    });
    assert.ok(injected);
    assert.deepEqual(
        (await offers(competitor)).map((f) => f.rider_id),
        [a.id],
    );
    assert.deepEqual(
        (await offers(target)).map((f) => f.rider_id),
        [b.id],
    );
    const { rows } = await pool.query(
        `
        SELECT j.attempts, j.due_at=f.expires_at AS exact
        FROM jobs j JOIN offers f USING(order_id)
        JOIN order_events e USING(order_id)
        WHERE j.order_id=$1 AND e.kind='OFFER_CREATED'`,
        [target],
    );
    assert.deepEqual(rows, [{ attempts: 1, exact: true }]);
});
