import type { Pressure } from "./surge.js";
import type { PoolClient } from "pg";
import { lockNearestSlot } from "./locations.js";

type Job = { order_id: string; status: string; restaurant_id: string; attempts: number };

// Call inside transaction(). The optional restaurant scope isolates individual queues.
export async function dispatchOne(
    db: PoolClient,
    radiusMeters = 5000,
    restaurantId: string | string[] | null = null,
    pressure: Pressure[] = [],
) {
    const scoped = typeof restaurantId === "string" ? [restaurantId] : restaurantId;
    const priority = pressure.map((p) => p.restaurant_id);
    // Give only new jobs a bounded one-second head start. Retries use
    // their real due time. Never make a future job eligible early.
    const { rows } = await db.query<Job>(
        `
    SELECT j.order_id,o.status,o.restaurant_id,j.attempts
    FROM jobs j JOIN orders o ON o.id=j.order_id
    WHERE j.due_at<=statement_timestamp()
      AND ($1::uuid[] IS NULL OR o.restaurant_id=ANY($1))
    ORDER BY j.due_at - CASE WHEN j.attempts=0 AND o.restaurant_id=ANY($2::uuid[])
        THEN interval '1 second' ELSE interval '0 seconds' END,j.due_at,j.order_id
    LIMIT 1 FOR UPDATE OF o,j SKIP LOCKED`,
        [scoped, priority],
    );
    const job = rows[0];
    if (!job) return false;
    const id = job.order_id;
    if (job.status !== "READY") {
        await db.query("DELETE FROM jobs WHERE order_id=$1", [id]);
        return true;
    }

    // Persist expiry and release the old slot before looking for the next rider.
    await db.query(
        `
    WITH expired AS (
        UPDATE offers SET state='EXPIRED'
        WHERE order_id=$1 AND state='PENDING' AND expires_at<=clock_timestamp()
        RETURNING id,rider_id
    )
    INSERT INTO order_events(order_id,kind,details)
    SELECT $1,'OFFER_EXPIRED',jsonb_build_object('offer_id',id,'rider_id',rider_id)
    FROM expired`,
        [id],
    );

    const live = await db.query<{ state: string }>(
        "SELECT state FROM offers WHERE order_id=$1 AND state IN ('PENDING','ASSIGNED')",
        [id],
    );
    if (live.rows[0]?.state === "ASSIGNED") {
        await db.query("DELETE FROM jobs WHERE order_id=$1", [id]);
        return true;
    }
    // A competing worker can commit after our selection snapshot but before
    // we acquire the slot lock. Refresh at READ COMMITTED only on conflict.
    // Bound the work per claim and keep the normal delay for an empty fleet.
    for (let attempt = 0; !live.rows.length && attempt < 3; attempt++) {
        const slot = await lockNearestSlot(db, id, radiusMeters);
        if (!slot) break;
        const surge =
            job.attempts === 0
                ? pressure.find((p) => p.restaurant_id === job.restaurant_id)
                : undefined;
        const created = await db.query(
            `
    WITH created AS (
        INSERT INTO offers(order_id,rider_id,slot_no) VALUES ($1,$2,$3)
        ON CONFLICT DO NOTHING RETURNING id,rider_id,expires_at
    )
    INSERT INTO order_events(order_id,kind,details)
    SELECT $1,'OFFER_CREATED',jsonb_build_object('offer_id',id,'rider_id',rider_id,'expires_at',expires_at) || $4::jsonb
    FROM created`,
            [
                id,
                slot.rider_id,
                slot.slot_no,
                surge ? { surge: { ...surge, priority_ms: 1000 } } : {},
            ],
        );
        if (created.rowCount === 1) break;
    }
    // Reuse the durable job as the expiry timer. No open transaction while waiting.
    await db.query(
        `
    UPDATE jobs SET attempts=attempts+1,due_at=COALESCE(
        (SELECT expires_at FROM offers WHERE order_id=$1 AND state='PENDING'),
        clock_timestamp()+interval '1 second'
    ) WHERE order_id=$1`,
        [id],
    );
    return true;
}
