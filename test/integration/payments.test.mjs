import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { fixture } from "./order-fixture.mjs";

async function setup(t, secret = randomUUID()) {
    const context = await fixture(t, secret);
    const { app, create, pool } = context;
    const { id, total } = (await create()).json();
    const event = {
        id: "evt_" + randomUUID(),
        type: "payment.succeeded",
        data: { order_id: id, amount: total },
    };
    const raw = JSON.stringify(event, null, 2) + "\n";
    const sign = (body, ts = Math.floor(Date.now() / 1000)) => {
        const digest = createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
        return `t=${ts},v1=${digest}`;
    };
    const post = (payload = raw, signature = sign(payload)) =>
        app.inject({
            method: "POST",
            url: "/api/payments/webhook",
            headers: {
                "content-type": "application/json; charset=utf-8",
                ...(signature === null ? {} : { "x-signature": signature }),
            },
            payload,
        });
    const counts = async () =>
        (
            await pool.query(
                `SELECT
 (SELECT count(*)::int FROM payments WHERE order_id=$1) AS payments,
 (SELECT count(*)::int FROM order_events WHERE order_id=$1 AND kind='PAYMENT_SUCCEEDED') AS events`,
                [id],
            )
        ).rows[0];
    return { ...context, id, event, raw, sign, post, counts };
}

test("only a signed payment unlocks restaurant acceptance and preserves the original status", async (t) => {
    const {
        change,
        get,
        id,
        post,
        customers: [c],
        restaurants: [s],
    } = await setup(t);
    assert.equal((await change(id, s, "ACCEPTED")).statusCode, 409);
    assert.equal((await post()).statusCode, 200);
    const order = (await get(id, c)).json();
    assert.equal(order.paid, true);
    assert.equal(order.status, "PLACED");
    assert.equal((await change(id, s, "ACCEPTED")).statusCode, 200);
    assert.equal((await post()).statusCode, 409);
});

test("webhook authenticates exact bytes and rejects absent, malformed, old and future signatures", async (t) => {
    const { post, sign, raw, event, counts } = await setup(t);
    const now = Math.floor(Date.now() / 1000);
    for (const signature of [
        null,
        "bad",
        sign(raw, now - 600),
        sign(raw, now + 600),
        sign(raw) + ",v1=0",
        sign(JSON.stringify(event)),
        sign(raw + " "),
    ]) {
        const r = await post(raw, signature);
        assert.equal(r.statusCode, 401);
        assert.equal(r.json().error.code, "INVALID_SIGNATURE");
    }
    assert.deepEqual(await counts(), { payments: 0, events: 0 });
});

test("invalid signed events, wrong amounts and cancelled orders cannot record payments", async (t) => {
    const {
        post,
        event,
        id,
        change,
        customers: [c],
        counts,
    } = await setup(t);
    assert.equal((await post("{")).statusCode, 400);
    assert.equal(
        (await post(JSON.stringify({ ...event, type: "payment.failed" }))).statusCode,
        400,
    );
    const data = (patch) => JSON.stringify({ ...event, data: { ...event.data, ...patch } });
    assert.equal((await post(data({ order_id: randomUUID() }))).statusCode, 404);
    assert.equal((await post(data({ amount: 1 }))).statusCode, 409);
    assert.equal((await change(id, c, "CANCELLED")).statusCode, 200);
    assert.equal((await post()).statusCode, 409);
    assert.deepEqual(await counts(), { payments: 0, events: 0 });
});

test("20 concurrent deliveries, a new event for a paid order and reuse across orders record one payment", async (t) => {
    const {
        post,
        counts,
        event,
        create,
        customers: [c],
        get,
    } = await setup(t);
    const responses = await Promise.all(Array.from({ length: 20 }, () => post()));
    assert.equal(responses.filter((r) => r.statusCode === 200).length, 1);
    assert.equal(responses.filter((r) => r.statusCode === 409).length, 19);
    assert.equal((await post(JSON.stringify({ ...event, id: randomUUID() }))).statusCode, 409);
    const other = (await create(c, {}, "second")).json();
    const replay = { ...event, data: { ...event.data, order_id: other.id } };
    assert.equal((await post(JSON.stringify(replay))).statusCode, 409);
    assert.equal((await get(other.id, c)).json().paid, false);
    assert.deepEqual(await counts(), { payments: 1, events: 1 });
});

test("empty webhook secret disables payment processing", async (t) => {
    const { post, counts } = await setup(t, "");
    assert.equal((await post()).statusCode, 503);
    assert.deepEqual(await counts(), { payments: 0, events: 0 });
});
