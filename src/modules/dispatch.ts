import type { PoolClient } from "pg";
import { lockNearestSlot } from "./locations.js";

type Job = { order_id: string; status: string };

// Call inside transaction(). The optional restaurant scope isolates individual queues.
export async function dispatchOne(
    db: PoolClient,
    radiusMeters = 5000,
    restaurantId: string | null = null,
) {
    const { rows } = await db.query<Job>(
        `
    SELECT j.order_id,o.status
    FROM jobs j JOIN orders o ON o.id=j.order_id
    WHERE j.due_at<=statement_timestamp()
      AND ($1::uuid IS NULL OR o.restaurant_id=$1)
    ORDER BY j.due_at,j.order_id
    LIMIT 1 FOR UPDATE OF o,j SKIP LOCKED`,
        [restaurantId],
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
    if (!live.rows.length) {
        const slot = await lockNearestSlot(db, id, radiusMeters);
        if (slot) {
            // A concurrent commit can make the candidate stale. Unique indexes decide the winner.
            await db.query(
                `
    WITH created AS (
        INSERT INTO offers(order_id,rider_id,slot_no) VALUES ($1,$2,$3)
        ON CONFLICT DO NOTHING RETURNING id,rider_id,expires_at
    )
    INSERT INTO order_events(order_id,kind,details)
    SELECT $1,'OFFER_CREATED',jsonb_build_object('offer_id',id,'rider_id',rider_id,'expires_at',expires_at)
    FROM created`,
                [id, slot.rider_id, slot.slot_no],
            );
        }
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
