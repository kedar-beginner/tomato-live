import { randomUUID } from "node:crypto";
import { buildApp } from "../../dist/app.js";
import { registerApi } from "../../dist/api.js";
import { createPool } from "../../dist/database/pool.js";
import { transaction } from "../../dist/database/transaction.js";

export async function fixture(t, webhookSecret = randomUUID(), jwtSecret = randomUUID()) {
    const pool = createPool(process.env);
    const app = buildApp(false, pool);
    registerApi(app, pool, true, jwtSecret, webhookSecret);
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
                "SELECT details->>'status' AS status FROM order_events WHERE order_id=$1 AND kind='STATUS' ORDER BY id",
                [id],
            )
        ).rows.map((r) => r.status);
    return { app, pool, create, get, change, pay, events, customers, restaurants, riders };
}
