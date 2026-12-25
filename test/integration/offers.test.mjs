import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { fixture } from "./order-fixture.mjs";
import { dispatchOne } from "../../dist/modules/dispatch.js";
import { transaction } from "../../dist/database/transaction.js";

async function setup(t) {
    const secret = randomUUID();
    const ctx = await fixture(t, secret);
    const {
        app,
        pool,
        customers: [buyer],
        restaurants: [shop],
        riders: [a, b],
    } = ctx;
    // Isolate this restaurant from other parallel dispatch tests.
    await pool.query(
        "UPDATE actors SET home=ST_SetSRID(ST_MakePoint(13,50),4326)::geography WHERE id=$1",
        [shop.id],
    );
    for (const [r, lat] of [
        [a, 50.001],
        [b, 50.003],
    ]) {
        const ping = await app.inject({
            method: "POST",
            url: "/api/riders/" + r.id + "/location",
            headers: { authorization: "Bearer " + r.token },
            payload: { lat, lng: 13 },
        });
        assert.equal(ping.statusCode, 200);
    }
    const { id, total } = (await ctx.create()).json();
    const payload = JSON.stringify({
        id: randomUUID(),
        type: "payment.succeeded",
        data: { order_id: id, amount: total },
    });
    const ts = Math.floor(Date.now() / 1000);
    const mac = createHmac("sha256", secret)
        .update(ts + "." + payload)
        .digest("hex");
    const paid = await app.inject({
        method: "POST",
        url: "/api/payments/webhook",
        payload,
        headers: { "content-type": "application/json", "x-signature": "t=" + ts + ",v1=" + mac },
    });
    assert.equal(paid.statusCode, 200);
    for (const status of ["ACCEPTED", "READY"])
        assert.equal((await ctx.change(id, shop, status)).statusCode, 200);
    const tick = () => transaction(pool, (db) => dispatchOne(db, 500, shop.id));
    assert.equal(await tick(), true);
    const list = (r, as = r) =>
        app.inject({
            url: "/api/riders/" + r.id + "/offers",
            headers: as ? { authorization: "Bearer " + as.token } : {},
        });
    const response = await list(a);
    assert.equal(response.statusCode, 200);
    const offer = response.json().offers[0].offer_id;
    assert.deepEqual(response.json(), { offers: [{ offer_id: offer, order_id: id }] });
    const accept = (r = a, key = offer, as = r) =>
        app.inject({
            method: "POST",
            url: "/api/riders/" + r.id + "/offers/" + key + "/accept",
            headers: { authorization: "Bearer " + as.token },
        });
    return { ...ctx, id, a, b, buyer, tick, list, accept, offer };
}

test("rider inbox and acceptance enforce role, identity and offer ownership", async (t) => {
    const { a, b, buyer, list, accept, offer } = await setup(t);
    assert.equal((await list(a, null)).statusCode, 401);
    assert.equal((await list(a, buyer)).statusCode, 403);
    assert.equal((await list(a, b)).statusCode, 403);
    assert.deepEqual((await list(b)).json(), { offers: [] });
    assert.equal((await accept(a, offer, b)).statusCode, 403);
    assert.equal((await accept(a, offer, buyer)).statusCode, 403);
    assert.equal((await accept(b)).statusCode, 404);
    assert.equal((await accept(a, "bad-id")).statusCode, 400);
    assert.equal((await accept(a, randomUUID())).statusCode, 404);
    assert.equal((await list(a)).json().offers.length, 1);
});

test("20 simultaneous accepts produce one assignment, one event and no remaining job", async (t) => {
    const { id, a, offer, accept, list, pool } = await setup(t);
    const results = await Promise.all(Array.from({ length: 20 }, () => accept()));
    const success = results.filter((r) => r.statusCode === 200);
    assert.equal(success.length, 1);
    assert.deepEqual(success[0].json(), { order_id: id, offer_id: offer, status: "ASSIGNED" });
    assert.equal(results.filter((r) => r.statusCode === 409).length, 19);
    assert.deepEqual((await list(a)).json(), { offers: [] });
    for (const [query, count] of [
        ["SELECT 1 FROM jobs WHERE order_id=$1", 0],
        ["SELECT 1 FROM offers WHERE order_id=$1 AND state='ASSIGNED'", 1],
        ["SELECT 1 FROM order_events WHERE order_id=$1 AND kind='RIDER_ASSIGNED'", 1],
    ]) {
        assert.equal((await pool.query(query, [id])).rowCount, count);
    }
});

test("expired offers disappear before cleanup and cannot steal the replacement", async (t) => {
    const { pool, id, a, b, offer, list, accept, tick } = await setup(t);
    await pool.query(
        "UPDATE offers SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
        [offer],
    );
    await pool.query("UPDATE jobs SET due_at=clock_timestamp() WHERE order_id=$1", [id]);
    assert.deepEqual((await list(a)).json(), { offers: [] });
    assert.equal((await accept()).json().error.code, "OFFER_EXPIRED");
    await Promise.all([tick(), accept()]);
    await tick();
    const next = (await list(b)).json().offers[0];
    assert.equal(next.order_id, id);
    assert.equal((await accept(b, next.offer_id)).statusCode, 200);
    assert.equal((await accept()).json().error.code, "OFFER_EXPIRED");
    const assigned = await pool.query(
        "SELECT rider_id FROM offers WHERE order_id=$1 AND state='ASSIGNED'",
        [id],
    );
    assert.deepEqual(assigned.rows, [{ rider_id: b.id }]);
});

test("an accept blocked on the order lock must check the deadline after waiting", async (t) => {
    const { pool, id, offer, accept } = await setup(t);
    const holder = await pool.connect();
    let waiting;
    try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [id]);
        waiting = accept().then((r) => r);
        // Verify the request is really waiting before allowing the deadline to pass.
        let blocked = false;
        for (let i = 0; i < 100 && !blocked; i++) {
            const res = await holder.query(
                "SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))",
            );
            blocked = res.rowCount > 0;
            if (!blocked) await sleep(10);
        }
        assert.ok(blocked);
        await holder.query(
            "UPDATE offers SET expires_at=clock_timestamp()+interval '50 milliseconds' WHERE id=$1",
            [offer],
        );
        await holder.query("SELECT pg_sleep(0.1)");
        await holder.query("COMMIT");
    } finally {
        holder.release(true);
    }
    const result = await waiting;
    assert.equal(result.statusCode, 409);
    assert.equal(result.json().error.code, "OFFER_EXPIRED");
});

test("a stale rider must refresh location before accepting a still-valid offer", async (t) => {
    const { pool, a, list, accept } = await setup(t);
    await pool.query(
        "UPDATE positions SET seen_at=clock_timestamp()-interval '61 seconds' WHERE rider_id=$1",
        [a.id],
    );
    assert.deepEqual((await list(a)).json(), { offers: [] });
    assert.equal((await accept()).statusCode, 409);
    await pool.query("UPDATE positions SET seen_at=clock_timestamp() WHERE rider_id=$1", [a.id]);
    assert.equal((await accept()).statusCode, 200);
});

test("signed payment through delivery keeps READY until pickup and releases the slot", async (t) => {
    const { pool, id, a, b, buyer, get, change, accept } = await setup(t);
    assert.equal((await accept()).statusCode, 200);
    const order = (await get(id, buyer)).json();
    assert.equal(order.status, "READY");
    assert.equal(order.rider_id, a.id);
    assert.equal((await change(id, b, "PICKED_UP")).statusCode, 404);
    for (const status of ["PICKED_UP", "DELIVERED"])
        assert.equal((await change(id, a, status)).statusCode, 200);
    assert.equal((await get(id, buyer)).json().status, "DELIVERED");
    assert.deepEqual((await pool.query("SELECT state FROM offers WHERE order_id=$1", [id])).rows, [
        { state: "COMPLETED" },
    ]);
});
