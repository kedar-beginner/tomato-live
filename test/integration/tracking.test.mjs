import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./order-fixture.mjs";

async function setup(t) {
    const ctx = await fixture(t);
    const {
        app,
        pool,
        customers: [buyer, other],
        restaurants: [shop],
        riders: [rider],
    } = ctx;
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const { id } = (
        await ctx.create(buyer, { delivery_location: { lat: 26.2, lng: 91.69 } })
    ).json();
    const url = base + "/api/orders/" + id + "/track";
    const auth = (actor) => ({ authorization: "Bearer " + actor.token });
    const connect = (actor) =>
        fetch(url, { headers: actor ? auth(actor) : {}, signal: AbortSignal.timeout(10000) });
    async function open() {
        const res = await connect(buyer);
        assert.equal(res.status, 200);
        assert.match(res.headers.get("content-type"), /^text\/event-stream/);
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "";
        async function next() {
            while (true) {
                const split = buffer.indexOf("\n\n");
                if (split >= 0) {
                    const frame = buffer.slice(0, split);
                    buffer = buffer.slice(split + 2);
                    if (frame.startsWith("data: ")) return JSON.parse(frame.slice(6));
                    continue;
                }
                const { value, done } = await reader.read();
                if (done) return null;
                buffer += value;
            }
        }
        return { next, close: () => reader.cancel() };
    }
    async function change(actor, status) {
        const response = await ctx.change(id, actor, status);
        assert.equal(response.statusCode, 200, response.body);
    }
    async function assign() {
        await ctx.pay(id);
        await change(shop, "ACCEPTED");
        await change(shop, "READY");
        const result = await pool.query(
            "INSERT INTO offers(order_id,rider_id,slot_no) VALUES ($1,$2,1) RETURNING id",
            [id, rider.id],
        );
        const res = await app.inject({
            method: "POST",
            url: "/api/riders/" + rider.id + "/offers/" + result.rows[0].id + "/accept",
            headers: auth(rider),
        });
        assert.equal(res.statusCode, 200);
    }
    async function ping(lat) {
        const res = await app.inject({
            method: "POST",
            url: "/api/riders/" + rider.id + "/location",
            headers: auth(rider),
            payload: { lat, lng: 91.69 },
        });
        assert.equal(res.statusCode, 200);
    }
    return { id, connect, open, change, assign, ping, pool, buyer, other, shop, rider };
}

test("tracking authorizes the owning customer before sending SSE headers", async (t) => {
    const { connect, other, shop, rider } = await setup(t);
    for (const [actor, status] of [
        [null, 401],
        [other, 404],
        [shop, 403],
        [rider, 403],
    ]) {
        const res = await connect(actor);
        assert.equal(res.status, status);
        assert.ok((await res.json()).error.code);
    }
});

test("live SSE carries assignment, movement, pickup and delivery with a changing ETA", async (t) => {
    const { id, open, assign, ping, rider, change } = await setup(t);
    const stream = await open();
    const initial = await stream.next();
    assert.equal(initial.order_id, id);
    assert.equal(initial.status, "PLACED");
    assert.equal(initial.location, null);
    assert.equal(initial.eta_seconds, null);
    await assign();
    let ready = await stream.next();
    while (ready && !ready.rider_id) ready = await stream.next();
    assert.equal(ready.status, "READY");
    assert.equal(ready.rider_id, rider.id);
    assert.deepEqual(ready.status_history, ["PLACED", "ACCEPTED", "READY"]);
    assert.ok(ready.eta_seconds > 300 && ready.eta_seconds < 800);
    await ping(26.17);
    const away = await stream.next();
    assert.equal(away.location.lat, 26.17);
    assert.ok(away.eta_seconds > ready.eta_seconds);
    await change(rider, "PICKED_UP");
    const picked = await stream.next();
    assert.equal(picked.status, "PICKED_UP");
    assert.ok(picked.eta_seconds < away.eta_seconds);
    await ping(26.199);
    const near = await stream.next();
    assert.equal(near.location.lng, 91.69);
    assert.ok(near.eta_seconds > 0 && near.eta_seconds < 40);
    await change(rider, "DELIVERED");
    const end = await stream.next();
    assert.equal(end.status, "DELIVERED");
    assert.equal(end.eta_seconds, 0);
    assert.equal(end.location, null);
    assert.equal(await stream.next(), null);
});

test("stale positions hide coordinates and ETA until the next ping", async (t) => {
    const { open, assign, pool, rider, ping } = await setup(t);
    await assign();
    const stream = await open();
    assert.ok((await stream.next()).location.seen_at);
    await pool.query(
        "UPDATE positions SET seen_at=clock_timestamp()-interval '61 seconds' WHERE rider_id=$1",
        [rider.id],
    );
    const stale = await stream.next();
    assert.equal(stale.location, null);
    assert.equal(stale.eta_seconds, null);
    await ping(26.181);
    assert.equal((await stream.next()).location.lat, 26.181);
    await stream.close();
});

test("closing one viewer leaves the other active and reconnect returns current state", async (t) => {
    const { open, assign, ping } = await setup(t);
    await assign();
    const a = await open(),
        b = await open();
    assert.deepEqual(await a.next(), await b.next());
    await a.close();
    await ping(26.177);
    const update = await b.next();
    assert.equal(update.location.lat, 26.177);
    const again = await open();
    assert.deepEqual(await again.next(), update);
    await b.close();
    await again.close();
});

test("cancellation sends a final event and terminal orders close on reconnect", async (t) => {
    const { open, buyer, change } = await setup(t);
    const stream = await open();
    assert.equal((await stream.next()).status, "PLACED");
    await change(buyer, "CANCELLED");
    const final = await stream.next();
    assert.equal(final.status, "CANCELLED");
    assert.equal(final.eta_seconds, null);
    assert.equal(await stream.next(), null);
    const again = await open();
    assert.deepEqual(await again.next(), final);
    assert.equal(await again.next(), null);
});
