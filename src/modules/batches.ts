import type { Pool, PoolClient } from "pg";
import { randomUUID } from "node:crypto";

// Take this before an order lock. Simultaneous accepts for different slots
// then see one another under READ COMMITTED. Location writes stay independent.
export async function lockRoute(db: PoolClient, rider: string) {
    await db.query("SELECT id FROM actors WHERE id=$1 FOR NO KEY UPDATE", [rider]);
}

// Pair only accepted orders still waiting at the same pickup. Each order
// can join at most one route over its lifetime, even after a partial delivery.
export async function planBatch(db: PoolClient, rider: string, id: string) {
    const {
        rows: [pair],
    } = await db.query<{ other: string; new_first: boolean; meters: number }>(
        `
    WITH distances AS (
        SELECT b.id AS other, ST_Distance(a.home,n.destination) AS d1,
               ST_Distance(a.home,b.destination) AS d2,
               ST_Distance(n.destination,b.destination) AS gap
        FROM orders n JOIN actors a ON a.id=n.restaurant_id
        JOIN offers f ON f.rider_id=$1 AND f.state='ASSIGNED'
        JOIN orders b ON b.id=f.order_id AND b.id<>n.id AND b.status='READY'
        JOIN actors shop ON shop.id=b.restaurant_id
        WHERE n.id=$2 AND n.status='READY' AND ST_Equals(shop.home::geometry,a.home::geometry)
          AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.order_id=b.id AND e.kind='BATCH_PLANNED')
    )
    SELECT other, (d1<d2 OR (d1=d2 AND $2::uuid<other)) AS new_first,
           round(least(d1,d2)+gap)::int AS meters
    FROM distances
    WHERE gap<=1500 AND least(d1,d2)+gap<=1.25*greatest(d1,d2)
    ORDER BY least(d1,d2)+gap,other LIMIT 1`,
        [rider, id],
    );
    if (!pair) return;
    const [first, second] = pair.new_first ? [id, pair.other] : [pair.other, id];
    const batch = randomUUID();
    await db.query(
        `
    INSERT INTO order_events(order_id,kind,details)
    VALUES ($1,'BATCH_PLANNED',$3),($2,'BATCH_PLANNED',$4)`,
        [
            first,
            second,
            { batch_id: batch, stop: 1, partner: second, meters: pair.meters },
            { batch_id: batch, stop: 2, partner: first, meters: pair.meters },
        ],
    );
}

// A route is visible only while both offers still belong to this rider.
// The normal order API continues to handle single remaining deliveries.
export async function activeBatches(pool: Pool, rider: string) {
    const { rows } = await pool.query(
        `
    SELECT e.details->>'batch_id' AS batch_id,(e.details->>'meters')::int AS distance_m,
      json_build_object('lat',ST_Y(a.home::geometry),'lng',ST_X(a.home::geometry)) AS pickup,
      json_build_array(
        json_build_object('order_id',o.id,'status',o.status,'lat',ST_Y(o.destination::geometry),'lng',ST_X(o.destination::geometry)),
        json_build_object('order_id',b.id,'status',b.status,'lat',ST_Y(b.destination::geometry),'lng',ST_X(b.destination::geometry))
      ) AS stops
    FROM offers f JOIN orders o ON o.id=f.order_id
    JOIN actors a ON a.id=o.restaurant_id
    JOIN order_events e ON e.order_id=o.id AND e.kind='BATCH_PLANNED' AND e.details->>'stop'='1'
    JOIN offers g ON g.rider_id=f.rider_id AND g.order_id=(e.details->>'partner')::uuid AND g.state='ASSIGNED'
    JOIN orders b ON b.id=g.order_id
    WHERE f.rider_id=$1 AND f.state='ASSIGNED' ORDER BY e.id`,
        [rider],
    );
    return { batches: rows };
}
