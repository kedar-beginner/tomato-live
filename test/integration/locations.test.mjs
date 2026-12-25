import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./order-fixture.mjs";
import { lockNearestSlot } from "../../dist/modules/locations.js";
import { transaction } from "../../dist/database/transaction.js";

async function setup(t) {
    const ctx = await fixture(t);
    const {
        app,
        pool,
        riders: [first, second],
        restaurants: [shop],
        customers: [buyer],
    } = ctx;
    const ping = (rider, payload, id = rider.id) =>
        app.inject({
            method: "POST",
            url: "/api/riders/" + id + "/location",
            headers: { authorization: "Bearer " + rider.token },
            payload,
        });
    // Move the pickup away from concurrently seeded actors in the other test suites.
    const origin = { lat: -42.37, lng: 148.59 };
    await pool.query(
        "UPDATE actors SET home=ST_SetSRID(ST_MakePoint($1,$2),4326)::geography WHERE id=$3",
        [origin.lng, origin.lat, shop.id],
    );
    const near = { ...origin, lat: origin.lat + 0.001 };
    const far = { ...origin, lat: origin.lat + 0.003 };
    async function ready(key) {
        const { id } = (await ctx.create(buyer, {}, key)).json();
        await ctx.pay(id);
        for (const status of ["ACCEPTED", "READY"])
            assert.equal((await ctx.change(id, shop, status)).statusCode, 200);
        return id;
    }
    async function pair() {
        const id = await ready("one");
        assert.equal((await ping(first, near)).statusCode, 200);
        assert.equal((await ping(second, far)).statusCode, 200);
        return id;
    }
    const find = (id, radius = 500) => transaction(pool, (db) => lockNearestSlot(db, id, radius));
    return { pool, first, second, buyer, near, far, ping, ready, pair, find };
}

test("only the authenticated rider can send valid coordinates", async (t) => {
    const { ping, first, second, buyer, near } = await setup(t);
    assert.equal((await ping(first, near, second.id)).statusCode, 403);
    assert.equal((await ping(buyer, near, first.id)).statusCode, 403);
    assert.equal((await ping(first, near, "bad")).statusCode, 400);
    for (const payload of [
        { lat: 91, lng: 0 },
        { lat: 0, lng: -181 },
        { lat: "1", lng: 1 },
        { lat: 0 },
        { ...near, seen_at: "2099-01-01" },
    ]) {
        assert.equal((await ping(first, payload)).json().error.code, "INVALID_LOCATION");
    }
});

test("parallel pings maintain a single position with longitude and latitude in the correct order", async (t) => {
    const { pool, ping, first, near } = await setup(t);
    await pool.query("DELETE FROM positions WHERE rider_id=$1", [first.id]);
    const batch = await Promise.all(
        Array.from({ length: 20 }, (_, i) => ping(first, { lat: i, lng: 90 })),
    );
    assert.ok(batch.every((r) => r.statusCode === 200));
    const response = (await ping(first, near)).json();
    assert.equal(response.updated, true);
    const { rows } = await pool.query(
        "SELECT ST_X(point::geometry) AS lng, ST_Y(point::geometry) AS lat,seen_at FROM positions WHERE rider_id=$1",
        [first.id],
    );
    assert.deepEqual(rows, [{ ...near, seen_at: new Date(response.seen_at) }]);
});

test("radius and distance use the restaurant pickup and follow rider movement", async (t) => {
    const { pair, find, ping, first, second } = await setup(t);
    const id = await pair();
    assert.equal(await find(id, 100), null);
    const match = await find(id, 150);
    assert.equal(match.rider_id, first.id);
    assert.ok(match.distance_m > 110 && match.distance_m < 112);
    await ping(first, { lat: 0, lng: 0 });
    assert.equal((await find(id)).rider_id, second.id);
});

test("a rider silent for 60 seconds is excluded until a fresh ping", async (t) => {
    const { pool, pair, find, first, second, ping, near } = await setup(t);
    const id = await pair();
    await pool.query(
        "UPDATE positions SET seen_at=clock_timestamp()-interval '60 seconds' WHERE rider_id=$1",
        [first.id],
    );
    assert.equal((await find(id)).rider_id, second.id);
    await ping(first, near);
    assert.equal((await find(id)).rider_id, first.id);
});

test("pending and assigned offers occupy slots, expired riders are skipped for that order", async (t) => {
    const { pool, pair, ready, find, first, second } = await setup(t);
    const id = await pair();
    const other = await ready("two");
    await pool.query("INSERT INTO offers(order_id,rider_id,slot_no) VALUES ($1,$2,1)", [
        other,
        first.id,
    ]);
    assert.equal(await find(other), null);
    assert.equal((await find(id)).rider_id, second.id);
    await pool.query("UPDATE offers SET state='ASSIGNED' WHERE order_id=$1", [other]);
    assert.equal((await find(id)).rider_id, second.id);
    await pool.query("INSERT INTO rider_slots(rider_id,slot_no) VALUES ($1,2)", [first.id]);
    const slot = await find(id);
    assert.equal(slot.rider_id, first.id);
    assert.equal(slot.slot_no, 2);
    await pool.query(
        "INSERT INTO offers(order_id,rider_id,slot_no,state) VALUES ($1,$2,2,'EXPIRED')",
        [id, first.id],
    );
    assert.equal((await find(id)).rider_id, second.id);
});

test(
    "a second transaction skips a locked slot and can reuse it after commit",
    { timeout: 10000 },
    async (t) => {
        const { pool, pair, ready, find, first, second } = await setup(t);
        const id = await pair();
        const other = await ready("two");
        await transaction(pool, async (db) => {
            assert.equal((await lockNearestSlot(db, id, 500)).rider_id, first.id);
            assert.equal((await find(other)).rider_id, second.id);
        });
        assert.equal((await find(other)).rider_id, first.id);
    },
);
