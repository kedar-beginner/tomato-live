import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./order-fixture.mjs";
import { transaction } from "../../dist/database/transaction.js";
import { dispatchOne } from "../../dist/modules/dispatch.js";
import { snapshots, etaSeconds } from "../../dist/modules/tracking.js";

async function setup(t) {
    const ctx = await fixture(t);
    const {
        pool,
        app,
        riders: [r, other],
        restaurants: [shop],
        customers: [buyer],
    } = ctx;
    await pool.query("INSERT INTO rider_slots(rider_id,slot_no) VALUES ($1,2)", [r.id]);
    await pool.query("UPDATE actors SET home=ST_Point(-70,40,4326)::geography WHERE id=$1", [
        shop.id,
    ]);
    await pool.query(
        "UPDATE positions SET point=ST_Point(-70,40,4326)::geography WHERE rider_id=$1",
        [r.id],
    );
    async function prepare(lat, lng = -70) {
        const { id } = (
            await ctx.create(buyer, { delivery_location: { lat, lng } }, String(lat))
        ).json();
        await ctx.pay(id);
        for (const s of ["ACCEPTED", "READY"])
            assert.equal((await ctx.change(id, shop, s)).statusCode, 200);
        await transaction(pool, (db) => dispatchOne(db, 300, shop.id));
        const {
            rows: [offer],
        } = await pool.query("SELECT id FROM offers WHERE order_id=$1 AND rider_id=$2", [id, r.id]);
        assert.ok(offer);
        return {
            id,
            accept: () =>
                app.inject({
                    method: "POST",
                    url: "/api/riders/" + r.id + "/offers/" + offer.id + "/accept",
                    headers: { authorization: "Bearer " + r.token },
                }),
        };
    }
    const route = (as = r) =>
        app.inject({
            url: "/api/riders/" + r.id + "/batches",
            headers: { authorization: "Bearer " + as.token },
        });
    const batches = async () => (await route()).json().batches;
    const status = async (id, value) =>
        assert.equal((await ctx.change(id, r, value)).statusCode, 200);
    return { pool, prepare, route, batches, status, other, buyer };
}
test("racing accepts plan one shared pickup with ordered stops and route-aware ETA", async (t) => {
    const { pool, prepare, route, batches, status, other, buyer } = await setup(t);
    const far = await prepare(40.009),
        close = await prepare(40.005, -69.997);
    assert.deepEqual(await batches(), []);
    const results = await Promise.all([far.accept(), close.accept()]);
    assert.deepEqual(
        results.map((r) => r.statusCode),
        [200, 200],
    );
    const plans = await batches();
    assert.equal(plans.length, 1);
    const [plan] = plans;
    assert.deepEqual(
        plan.stops.map((s) => s.order_id),
        [close.id, far.id],
    );
    assert.deepEqual(plan.pickup, { lat: 40, lng: -70 });
    assert(plan.distance_m > 1050 && plan.distance_m < 1250);
    assert.equal((await route(other)).statusCode, 403);
    assert.equal((await route(buyer)).statusCode, 403);
    assert.equal((await close.accept()).statusCode, 409);
    const eta = async () => etaSeconds((await snapshots(pool, [far.id], buyer.id)).get(far.id));
    assert.equal(await eta(), Math.ceil(plan.distance_m * 0.225) + 60);
    await status(close.id, "PICKED_UP");
    await status(far.id, "PICKED_UP");
    const before = await eta();
    await status(close.id, "DELIVERED");
    assert.deepEqual(await batches(), []);
    assert((await eta()) < before);
    await status(far.id, "DELIVERED");
    assert.equal(await eta(), 0);
    assert.equal(
        (
            await pool.query(
                "SELECT count(*)::int AS n FROM order_events WHERE kind='BATCH_PLANNED' AND order_id=ANY($1::uuid[])",
                [[far.id, close.id]],
            )
        ).rows[0].n,
        2,
    );
});
test("opposite directions exceed the detour budget even with nearby destinations", async (t) => {
    const { prepare, batches } = await setup(t);
    for (const lat of [40.005, 39.995])
        assert.equal((await (await prepare(lat)).accept()).statusCode, 200);
    assert.deepEqual(await batches(), []);
});
test("a departed rider does not retroactively share the pickup", async (t) => {
    const { prepare, batches, status } = await setup(t);
    const first = await prepare(40.003);
    assert.equal((await first.accept()).statusCode, 200);
    await status(first.id, "PICKED_UP");
    assert.equal((await (await prepare(40.004)).accept()).statusCode, 200);
    assert.deepEqual(await batches(), []);
});
