import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../../dist/app.js";
import { registerApi } from "../../dist/api.js";
import { createPool } from "../../dist/database/pool.js";
import { transaction } from "../../dist/database/transaction.js";

async function fixture(t) {
    const pool = createPool(process.env);
    const app = buildApp(false, pool);
    registerApi(app, pool, true, randomUUID());
    const near = { lat: 26.18, lng: 91.69 };
    const res = await app.inject({
        method: "POST",
        url: "/api/eval/actors",
        payload: { riders: 2, restaurants: 2, customers: 2, near, rider_capacity: 1 },
    });
    const { customers, restaurants, riders } = res.json();
    const ids = [...customers, ...restaurants, ...riders].map((a) => a.id);
    t.after(async () => {
        try {
            await transaction(pool, async (db) => {
                for (const table of ["order_events", "jobs", "offers", "payments"])
                    await db.query(
                        `DELETE FROM ${table} WHERE order_id IN (SELECT id FROM orders WHERE customer_id=ANY($1::uuid[]))`,
                        [ids],
                    );
                await db.query("DELETE FROM orders WHERE customer_id=ANY($1::uuid[])", [ids]);
                await db.query("DELETE FROM positions WHERE rider_id=ANY($1::uuid[])", [ids]);
                await db.query("DELETE FROM rider_slots WHERE rider_id=ANY($1::uuid[])", [ids]);
                await db.query("DELETE FROM actors WHERE id=ANY($1::uuid[])", [ids]);
            });
        } finally {
            await app.close();
        }
    });
    const body = { restaurant_id: restaurants[0].id, total: 15000, delivery_location: near };
    const auth = (a) => ({ authorization: "Bearer " + a.token });
    const create = (a = customers[0], patch = {}, key = "same") =>
        app.inject({
            method: "POST",
            url: "/api/orders",
            headers: { ...auth(a), ...(key === null ? {} : { "idempotency-key": key }) },
            payload: { ...body, ...patch },
        });
    const get = (id, a) => app.inject({ url: "/api/orders/" + id, headers: auth(a) });
    const change = (id, a, status) =>
        app.inject({
            method: "POST",
            url: "/api/orders/" + id + "/status",
            headers: auth(a),
            payload: { status },
        });
    // Isolate order transitions from the provider and worker.
    const pay = (id) =>
        pool.query("INSERT INTO payments(event_id,order_id,amount) VALUES($1,$2,$3)", [
            randomUUID(),
            id,
            body.total,
        ]);
    const events = async (id) =>
        (
            await pool.query(
                "SELECT details->>'status' AS status FROM order_events WHERE order_id=$1 ORDER BY id",
                [id],
            )
        ).rows.map((r) => r.status);
    return { pool, create, get, change, pay, events, customers, restaurants, riders };
}

test("concurrent retries produce one receipt and one event per customer key", async (t) => {
    const { create, events, customers } = await fixture(t);
    const responses = await Promise.all(Array.from({ length: 20 }, () => create()));
    assert.equal(responses.filter((r) => r.statusCode === 201).length, 1);
    assert.equal(responses.filter((r) => r.statusCode === 200).length, 19);
    const receipt = responses[0].json();
    for (const r of responses) assert.deepEqual(r.json(), receipt);
    assert.deepEqual(await events(receipt.id), ["PLACED"]);
    assert.equal((await create(customers[0], { total: 2 })).statusCode, 409);
    const other = await create(customers[1]);
    assert.equal(other.statusCode, 201);
    assert.notEqual(other.json().id, receipt.id);
});

test("creation requires a customer, key, valid destination, total and restaurant", async (t) => {
    const {
        create,
        customers: [c],
        riders: [r],
    } = await fixture(t);
    assert.equal((await create(r)).statusCode, 403);
    assert.equal((await create(c, {}, null)).statusCode, 400);
    for (const patch of [
        { total: 0 },
        { total: 1.5 },
        { delivery_location: { lat: 91, lng: 1 } },
        { status: "READY" },
    ])
        assert.equal((await create(c, patch)).statusCode, 400);
    assert.equal((await create(c, { restaurant_id: r.id })).statusCode, 404);
});

test("ownership, payment and cancellation rules survive retries", async (t) => {
    const {
        create,
        get,
        change,
        pay,
        events,
        customers: [c, other],
        restaurants: [s, s2],
    } = await fixture(t);
    const receipt = (await create()).json();
    const { id } = receipt;
    assert.equal((await get(id, other)).statusCode, 404);
    assert.equal((await change(id, s2, "ACCEPTED")).statusCode, 404);
    assert.equal((await change(id, c, "ACCEPTED")).statusCode, 403);
    assert.equal((await change(id, s, "READY")).statusCode, 409);
    assert.equal((await change(id, s, "ACCEPTED")).json().error.code, "PAYMENT_REQUIRED");
    await pay(id);
    assert.equal((await change(id, s, "ACCEPTED")).statusCode, 200);
    assert.equal((await change(id, c, "CANCELLED")).statusCode, 200);
    assert.equal((await change(id, s, "READY")).statusCode, 409);
    assert.deepEqual((await create()).json(), receipt);
    assert.equal((await get(id, c)).json().status, "CANCELLED");
    assert.deepEqual(await events(id), ["PLACED", "ACCEPTED", "CANCELLED"]);
});

test("racing READY queues once and only the assigned rider can complete delivery", async (t) => {
    const {
        pool,
        create,
        change,
        pay,
        events,
        customers: [c],
        restaurants: [s],
        riders: [r, other],
    } = await fixture(t);
    const { id } = (await create()).json();
    await pay(id);
    assert.equal((await change(id, s, "ACCEPTED")).statusCode, 200);
    const results = await Promise.all([change(id, s, "READY"), change(id, s, "READY")]);
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
    assert.equal((await change(id, c, "CANCELLED")).statusCode, 409);
    assert.equal((await pool.query("SELECT id FROM offers WHERE order_id=$1", [id])).rowCount, 0);
    assert.equal((await pool.query("DELETE FROM jobs WHERE order_id=$1", [id])).rowCount, 1);
    await pool.query(
        "INSERT INTO offers(order_id,rider_id,slot_no,state) VALUES($1,$2,1,'ASSIGNED')",
        [id, r.id],
    );
    assert.equal((await change(id, other, "PICKED_UP")).statusCode, 404);
    assert.equal((await change(id, r, "DELIVERED")).statusCode, 409);
    assert.equal((await change(id, r, "PICKED_UP")).statusCode, 200);
    assert.equal((await change(id, r, "DELIVERED")).statusCode, 200);
    assert.equal(
        (await pool.query("SELECT state FROM offers WHERE order_id=$1", [id])).rows[0].state,
        "COMPLETED",
    );
    assert.deepEqual(await events(id), ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED"]);
});
