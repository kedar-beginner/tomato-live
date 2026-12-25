import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createPool } from "../../dist/database/pool.js";

// Run against a local migrated database. Each fixture is discarded, even on failure.
function scenario(name, check) {
    test(name, async () => {
        const pool = createPool(process.env);
        try {
            const db = await pool.connect();
            try {
                await db.query("BEGIN");
                const actor = async (role) =>
                    (
                        await db.query(
                            "INSERT INTO actors(role,home) VALUES ($1,'POINT(91.69 26.18)') RETURNING id",
                            [role],
                        )
                    ).rows[0].id;
                const customer = await actor("customer");
                const restaurant = await actor("restaurant");
                const r1 = await actor("rider");
                const r2 = await actor("rider");
                await db.query("INSERT INTO rider_slots(rider_id,slot_no) VALUES ($1,1),($2,1)", [
                    r1,
                    r2,
                ]);
                const order = async (key) =>
                    (
                        await db.query(
                            `
                  INSERT INTO orders(customer_id,restaurant_id,destination,total,idem_key,original_body)
                  VALUES ($1,$2,'POINT(91.7 26.2)',25000,$3,'{}') RETURNING id`,
                            [customer, restaurant, key],
                        )
                    ).rows[0].id;
                const a = await order("first");
                const b = await order("second");
                const offer = (id, rider, slot = 1) =>
                    db.query("INSERT INTO offers(order_id,rider_id,slot_no) VALUES ($1,$2,$3)", [
                        id,
                        rider,
                        slot,
                    ]);
                await check({ db, a, b, r1, r2, customer, offer, order });
            } finally {
                try {
                    await db.query("ROLLBACK");
                } finally {
                    db.release();
                }
            }
        } finally {
            await pool.end();
        }
    });
}

scenario("customer cannot reuse a creation key", async ({ order }) => {
    await assert.rejects(order("first"), { code: "23505", constraint: "one_creation_per_key" });
});
scenario("an order cannot have two live riders", async ({ a, r1, r2, offer }) => {
    await offer(a, r1);
    await assert.rejects(offer(a, r2), { code: "23505", constraint: "one_live_offer_per_order" });
});
scenario("assigned slot cannot be reserved again", async ({ db, a, b, r1, offer }) => {
    await offer(a, r1);
    await db.query("UPDATE offers SET state='ASSIGNED' WHERE order_id=$1", [a]);
    await assert.rejects(offer(b, r1), { code: "23505", constraint: "one_live_offer_per_slot" });
});
scenario("dispatch cannot invent an extra slot", async ({ a, r1, offer }) => {
    await assert.rejects(offer(a, r1, 2), { code: "23503", constraint: "existing_slot" });
});
scenario(
    "expired offer preserves history and releases both resources",
    async ({ db, a, b, r1, r2, offer }) => {
        await offer(a, r1);
        await db.query("UPDATE offers SET state='EXPIRED' WHERE order_id=$1", [a]);
        await offer(b, r1);
        await offer(a, r2);
        assert.equal((await db.query("SELECT id FROM offers WHERE order_id=$1", [a])).rowCount, 2);
    },
);
scenario("mismatched payment amount is rejected", async ({ db, a }) => {
    await assert.rejects(
        db.query("INSERT INTO payments(event_id,order_id,amount) VALUES ($1,$2,1)", [
            randomUUID(),
            a,
        ]),
        { code: "23503", constraint: "payment_matches_total" },
    );
});
scenario("duplicate payment event is rejected across orders", async ({ db, a, b }) => {
    const event = randomUUID();
    const pay = (id) =>
        db.query("INSERT INTO payments(event_id,order_id,amount) VALUES ($1,$2,25000)", [
            event,
            id,
        ]);
    await pay(a);
    await assert.rejects(pay(b), { code: "23505", constraint: "payments_pkey" });
});
scenario("a customer cannot own a rider slot", async ({ db, customer }) => {
    await assert.rejects(
        db.query("INSERT INTO rider_slots(rider_id,slot_no) VALUES ($1,1)", [customer]),
        { code: "23503" },
    );
});
