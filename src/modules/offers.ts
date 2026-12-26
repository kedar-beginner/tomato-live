import { activeBatches, lockRoute, planBatch } from "./batches.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { transaction } from "../database/transaction.js";
import { ApiError, requireActor } from "./auth.js";

const riderPath = z.object({ id: z.uuid().toLowerCase() });
const offerPath = riderPath.extend({ offerId: z.uuid().toLowerCase() });
type Offer = { offer_id: string; order_id: string };

export function registerOffers(api: FastifyInstance, pool: Pool) {
    api.get("/api/riders/:id/batches", async (request) => {
        const path = riderPath.safeParse(request.params);
        if (!path.success) throw new ApiError(400, "INVALID_ID", "Expected a rider UUID");
        const rider = await requireActor(request, "rider", path.data.id);
        return activeBatches(pool, rider.sub);
    });

    api.get("/api/riders/:id/offers", async (request) => {
        const path = riderPath.safeParse(request.params);
        if (!path.success) throw new ApiError(400, "INVALID_ID", "Expected a rider UUID");
        const rider = await requireActor(request, "rider", path.data.id);
        const { rows } = await pool.query<Offer>(
            `
    SELECT f.id AS offer_id,f.order_id
    FROM offers f
    JOIN orders o ON o.id=f.order_id
    JOIN positions p ON p.rider_id=f.rider_id
    WHERE f.rider_id=$1 AND f.state='PENDING' AND o.status='READY'
      AND f.expires_at>statement_timestamp()
      AND p.seen_at>statement_timestamp()-interval '60 seconds'
    ORDER BY f.expires_at,f.id`,
            [rider.sub],
        );
        return { offers: rows };
    });

    api.post("/api/riders/:id/offers/:offerId/accept", async (request) => {
        const path = offerPath.safeParse(request.params);
        if (!path.success) throw new ApiError(400, "INVALID_ID", "Expected rider and offer UUIDs");
        const rider = await requireActor(request, "rider", path.data.id);
        const { offerId } = path.data;

        return transaction(pool, async (db) => {
            await lockRoute(db, rider.sub);
            // Serialize with dispatch and status changes before evaluating the deadline.
            const locked = await db.query<{ id: string; status: string }>(
                `
    SELECT o.id,o.status FROM orders o
    JOIN offers f ON f.order_id=o.id
    WHERE f.id=$1 AND f.rider_id=$2
    FOR UPDATE OF o`,
                [offerId, rider.sub],
            );
            const order = locked.rows[0];
            if (!order) throw new ApiError(404, "NO_OFFER", "Offer not found");
            if (order.status !== "READY")
                throw new ApiError(409, "ORDER_UNAVAILABLE", "Order is no longer ready");

            // Use the database clock after any lock wait. Keep the already reserved slot.
            const accepted = await db.query(
                `
    UPDATE offers SET state='ASSIGNED'
    WHERE id=$1 AND rider_id=$2 AND state='PENDING'
      AND expires_at>clock_timestamp()
      AND EXISTS (SELECT 1 FROM positions WHERE rider_id=$2
                  AND seen_at>clock_timestamp()-interval '60 seconds')`,
                [offerId, rider.sub],
            );
            if (accepted.rowCount !== 1) {
                const result = await db.query<{ expired: boolean }>(
                    `
    SELECT state='EXPIRED' OR (state='PENDING' AND expires_at<=clock_timestamp()) AS expired
    FROM offers WHERE id=$1`,
                    [offerId],
                );
                if (result.rows[0]?.expired)
                    throw new ApiError(409, "OFFER_EXPIRED", "Offer has expired");
                throw new ApiError(409, "OFFER_UNAVAILABLE", "Offer already used or rider offline");
            }
            await db.query("DELETE FROM jobs WHERE order_id=$1", [order.id]);
            await db.query(
                "INSERT INTO order_events(order_id,kind,details) VALUES ($1,'RIDER_ASSIGNED',$2)",
                [order.id, { rider_id: rider.sub, offer_id: offerId }],
            );
            await planBatch(db, rider.sub, order.id);
            return { order_id: order.id, offer_id: offerId, status: "ASSIGNED" };
        });
    });
}
