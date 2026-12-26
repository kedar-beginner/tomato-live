import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./order-fixture.mjs";
import { transaction } from "../../dist/database/transaction.js";
import { dispatchOne } from "../../dist/modules/dispatch.js";
import { surgeSnapshot } from "../../dist/modules/surge.js";

async function setup(t) {
    const ctx = await fixture(t);
    const {
        pool,
        restaurants: [quiet, busy],
        riders: [a, b],
    } = ctx;
    const scope = [quiet.id, busy.id];
    await pool.query(
        "UPDATE actors SET home=ST_Point(-42,-15,4326)::geography WHERE id=ANY($1::uuid[])",
        [scope],
    );
    await pool.query(
        "UPDATE positions SET point=ST_Point(-42,CASE WHEN rider_id=$1 THEN -15.001 ELSE -15.004 END,4326)::geography WHERE rider_id IN ($1,$2)",
        [a.id, b.id],
    );
    const ids = [];
    for (const shop of [quiet, busy, busy, busy]) {
        const { id } = (
            await ctx.create(ctx.customers[0], { restaurant_id: shop.id }, "surge-" + ids.length)
        ).json();
        ids.push(id);
        await ctx.pay(id);
        for (const s of ["ACCEPTED", "READY"])
            assert.equal((await ctx.change(id, shop, s)).statusCode, 200);
    }
    // Force deterministic relative ages without sleeps.
    await pool.query(
        `UPDATE jobs SET due_at=statement_timestamp()-interval '10 minutes'-
   CASE WHEN order_id=$1 THEN interval '500 milliseconds' ELSE interval '0 seconds' END
   WHERE order_id=ANY($2::uuid[])`,
        [ids[0], ids],
    );
    const sample = async () =>
        (await surgeSnapshot(pool, 500)).filter((p) => scope.includes(p.restaurant_id));
    const tick = async (pressure) =>
        transaction(pool, (db) => dispatchOne(db, 500, scope, pressure));
    const offered = async () =>
        (
            await pool.query(
                `SELECT f.rider_id,f.order_id,e.details->'surge' AS surge
 FROM offers f JOIN order_events e ON e.order_id=f.order_id AND e.kind='OFFER_CREATED'
 WHERE f.order_id=ANY($1::uuid[]) ORDER BY e.id`,
                [ids],
            )
        ).rows;
    return { pool, ids, a, b, busy, tick, sample, offered };
}
test("surge wins a close queue race while retaining the nearest rider and original deadline", async (t) => {
    const { ids, a, busy, tick, sample, offered, pool } = await setup(t);
    const pressure = await sample();
    assert.deepEqual(pressure, [{ restaurant_id: busy.id, waiting: 3, free_slots: 2 }]);
    await tick(pressure);
    const [first] = await offered();
    assert.notEqual(first.order_id, ids[0]);
    assert.equal(first.rider_id, a.id);
    assert.deepEqual(first.surge, { ...pressure[0], priority_ms: 1000 });
    assert.deepEqual(await sample(), []);
    const {
        rows: [timer],
    } = await pool.query(
        "SELECT abs(extract(epoch FROM expires_at-created_at)-30)<0.1 AS intact FROM offers WHERE order_id=$1",
        [first.order_id],
    );
    assert.equal(timer.intact, true);
});
test("an older job keeps priority, pending slots and silent riders do not count as supply", async (t) => {
    const { pool, ids, b, tick, sample, offered } = await setup(t);
    await pool.query("UPDATE jobs SET due_at=due_at-interval '2 seconds' WHERE order_id=$1", [
        ids[0],
    ]);
    await tick(await sample());
    const [first] = await offered();
    assert.equal(first.order_id, ids[0]);
    assert.equal(first.surge, null);
    assert.equal((await sample())[0].free_slots, 1);
    await pool.query(
        "UPDATE positions SET seen_at=clock_timestamp()-interval '61 seconds' WHERE rider_id=$1",
        [b.id],
    );
    assert.equal((await sample())[0].free_slots, 0);
    await tick(await sample());
    assert.equal((await offered()).length, 1);
});
test("ample capacity restores FIFO and stale surge samples cannot overbook", async (t) => {
    const { pool, ids, a, tick, sample, offered } = await setup(t);
    const stale = await sample();
    await pool.query("INSERT INTO rider_slots(rider_id,slot_no) VALUES ($1,2)", [a.id]);
    assert.deepEqual(await sample(), []);
    await tick(await sample());
    assert.equal((await offered())[0].order_id, ids[0]);
    await Promise.all(Array.from({ length: 8 }, () => tick(stale)));
    const offers = await offered();
    assert(offers.length <= 3);
    assert.equal(new Set(offers.map((o) => o.order_id)).size, offers.length);
    assert(offers.filter((o) => o.rider_id === a.id).length <= 2);
});
