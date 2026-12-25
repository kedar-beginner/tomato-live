import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../../dist/app.js";
import { registerApi } from "../../dist/api.js";
import { createPool } from "../../dist/database/pool.js";
import { transaction } from "../../dist/database/transaction.js";

const url = "/api/eval/actors";
const batch = {
    riders: 100,
    restaurants: 10,
    customers: 300,
    near: { lat: 26.185, lng: 91.69 },
    rider_capacity: 2,
};
const auth = (token) => ({ authorization: "Bearer " + token });

async function setup(t, enabled) {
    const pool = createPool(process.env);
    const app = buildApp(false, pool);
    t.after(() => app.close());
    registerApi(app, pool, enabled, randomUUID());
    await app.ready();
    return { app, pool };
}

test("disabled evaluation has no public registration route", async (t) => {
    const { app } = await setup(t, false);
    const r = await app.inject({ method: "POST", url, payload: batch });
    assert.equal(r.statusCode, 404);
    assert.equal(r.json().error.code, "NOT_FOUND");
});

test("bad coordinates, capacity, counts and attempts to add admins fail", async (t) => {
    const { app } = await setup(t, true);
    for (const patch of [
        { near: { lat: 91, lng: 0 } },
        { rider_capacity: 0 },
        { customers: 1.2 },
        { admins: 1 },
    ]) {
        const r = await app.inject({ method: "POST", url, payload: { ...batch, ...patch } });
        assert.equal(r.statusCode, 400);
        assert.equal(r.json().error.code, "INVALID_ACTORS");
        assert.ok(r.json().error.request_id);
    }
});

test("missing and malformed tokens receive a consistent 401", async (t) => {
    const { app } = await setup(t, false);
    for (const headers of [{}, auth("bad-token")]) {
        const r = await app.inject({ url: "/api/me", headers });
        assert.equal(r.statusCode, 401);
        assert.equal(r.json().error.code, "UNAUTHORIZED");
        assert.ok(r.json().error.request_id);
    }
});

test("evaluation batch creates all slots, positions and role-scoped tokens", async (t) => {
    const { app, pool } = await setup(t, true);
    const response = await app.inject({ method: "POST", url, payload: batch });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    const ids = Object.values(body)
        .flat()
        .map((x) => x.id);
    try {
        assert.equal(new Set(ids).size, 410);
        for (const role of ["rider", "restaurant", "customer"]) {
            const group = body[role + "s"];
            assert.equal(group.length, batch[role + "s"]);
            const headers = auth(group[0].token);
            const me = await app.inject({ url: "/api/me", headers });
            assert.deepEqual(me.json(), { id: group[0].id, role });
            const denied = await app.inject({ url: "/api/admin/summary", headers });
            assert.equal(denied.statusCode, 403);
        }
        assert.ok(body.riders.every((r) => r.capacity === 2));
        const result = await pool.query(
            `
            SELECT p.rider_id FROM positions p JOIN rider_slots s USING (rider_id)
            WHERE p.rider_id=ANY($1::uuid[]) AND ST_DWithin(p.point,
                ST_SetSRID(ST_MakePoint($2,$3),4326)::geography,1)
            GROUP BY p.rider_id HAVING count(*)=2`,
            [body.riders.map((r) => r.id), batch.near.lng, batch.near.lat],
        );
        assert.equal(result.rowCount, 100);
    } finally {
        // Only remove these newly issued fixtures. Never truncate shared tables.
        await transaction(pool, async (db) => {
            await db.query("DELETE FROM positions WHERE rider_id=ANY($1::uuid[])", [ids]);
            await db.query("DELETE FROM rider_slots WHERE rider_id=ANY($1::uuid[])", [ids]);
            await db.query("DELETE FROM actors WHERE id=ANY($1::uuid[])", [ids]);
        });
    }
});

test("admin token works with evaluation disabled and expires independently", async (t) => {
    const { default: Fastify } = await import("fastify");
    const { default: jwt } = await import("@fastify/jwt");
    const issuer = Fastify();
    const secret = randomUUID();
    const pool = createPool(process.env);
    const app = buildApp(false, pool);
    t.after(() => issuer.close());
    t.after(() => app.close());
    registerApi(app, pool, false, secret);
    await issuer.register(jwt, { secret });
    const claims = { sub: randomUUID(), role: "admin" };
    for (const [exp, expected] of [
        [60, 200],
        [-60, 401],
    ]) {
        const token = issuer.jwt.sign({ ...claims, exp: Math.floor(Date.now() / 1000) + exp });
        const res = await app.inject({ url: "/api/admin/summary", headers: auth(token) });
        assert.equal(res.statusCode, expected);
    }
});
