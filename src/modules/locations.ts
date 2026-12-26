import { rateLimit } from "./rate-limit.js";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { ApiError, requireActor } from "./auth.js";

const params = z.object({ id: z.uuid().toLowerCase() });
const location = z.strictObject({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
});

export function registerLocations(api: FastifyInstance, pool: Pool) {
    const limit = rateLimit(30);
    api.post("/api/riders/:id/location", async (request, reply) => {
        const actor = await requireActor(request, "rider");
        const path = params.safeParse(request.params);
        if (!path.success) throw new ApiError(400, "INVALID_ID", "Expected a rider UUID");
        if (actor.sub !== path.data.id)
            throw new ApiError(403, "FORBIDDEN", "Cannot update another rider");
        limit(reply, actor.sub);
        const input = location.safeParse(request.body);
        if (!input.success)
            throw new ApiError(
                400,
                "INVALID_LOCATION",
                "Expected numeric lat and lng within bounds",
            );
        const { lat, lng } = input.data;
        // Capture database arrival time before waiting for a concurrent writer.
        const result = await pool.query<{ seen_at: Date }>(
            `
 INSERT INTO positions (rider_id,point,seen_at)
 VALUES ($1,ST_SetSRID(ST_MakePoint($2,$3),4326)::geography,statement_timestamp())
 ON CONFLICT (rider_id) DO UPDATE
 SET point=EXCLUDED.point,seen_at=EXCLUDED.seen_at
 WHERE positions.seen_at <= EXCLUDED.seen_at
 RETURNING seen_at`,
            [actor.sub, lng, lat],
        );
        const saved = result.rows[0];
        if (!saved) return { rider_id: actor.sub, updated: false };
        return { rider_id: actor.sub, updated: true, seen_at: saved.seen_at };
    });
}

type Candidate = { rider_id: string; slot_no: number; distance_m: number };

// Worker must hold the order lock and insert the offer in this same transaction.
// The slot lock ends on commit. Partial unique indexes arbitrate any remaining races.
export async function lockNearestSlot(db: PoolClient, orderId: string, radiusMeters: number) {
    if (!Number.isFinite(radiusMeters) || radiusMeters <= 0)
        throw new RangeError("Expected a positive dispatch radius");
    const { rows } = await db.query<Candidate>(
        `
 SELECT s.rider_id,s.slot_no,ST_Distance(p.point,a.home) AS distance_m
 FROM orders o
 JOIN actors a ON a.id=o.restaurant_id
 JOIN positions p ON ST_DWithin(p.point,a.home,$2)
 JOIN rider_slots s ON s.rider_id=p.rider_id
 WHERE o.id=$1 AND o.status='READY'
 AND p.seen_at > statement_timestamp() - interval '60 seconds'
 AND NOT EXISTS (
   SELECT 1 FROM offers f WHERE f.rider_id=s.rider_id
   AND f.slot_no=s.slot_no AND f.state IN ('PENDING','ASSIGNED')
 )
 AND NOT EXISTS (
   SELECT 1 FROM offers f WHERE f.order_id=o.id
   AND (f.state IN ('PENDING','ASSIGNED') OR (f.rider_id=s.rider_id AND f.state='EXPIRED'
       AND f.expires_at > statement_timestamp() - interval '60 seconds'))
 )
 ORDER BY distance_m,s.rider_id,s.slot_no
 LIMIT 1 FOR UPDATE OF s SKIP LOCKED`,
        [orderId, radiusMeters],
    );
    return rows[0] ?? null;
}
