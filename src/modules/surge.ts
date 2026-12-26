import type { Pool, PoolClient } from "pg";

export type Pressure = { restaurant_id: string; waiting: number; free_slots: number };

// Sample only the oldest due work. A pressure estimate is advisory. Never use
// this snapshot to reserve a slot or to decide if an offer has expired.
export async function surgeSnapshot(db: Pool | PoolClient, radius: number) {
    const { rows } = await db.query<Pressure>(
        `
    WITH head AS MATERIALIZED (
        SELECT j.order_id FROM jobs j
        WHERE j.due_at<=statement_timestamp()
        ORDER BY j.due_at,j.order_id LIMIT 128
    ), demand AS MATERIALIZED (
        SELECT o.restaurant_id,count(*)::int AS waiting
        FROM head h JOIN orders o ON h.order_id=o.id
        WHERE o.status='READY' AND NOT EXISTS (
            SELECT FROM offers f WHERE f.order_id=o.id AND f.state IN ('PENDING','ASSIGNED')
        )
        GROUP BY o.restaurant_id HAVING count(*)>=3
    )
    SELECT d.restaurant_id,d.waiting,s.free_slots
    FROM demand d JOIN actors a ON a.id=d.restaurant_id
    CROSS JOIN LATERAL (
        SELECT count(*)::int AS free_slots
        FROM positions p JOIN rider_slots rs USING(rider_id)
        WHERE p.seen_at>statement_timestamp()-interval '60 seconds'
          AND ST_DWithin(p.point,a.home,$1)
          AND NOT EXISTS (
            SELECT FROM offers f WHERE f.rider_id=rs.rider_id
            AND f.slot_no=rs.slot_no AND f.state IN ('PENDING','ASSIGNED')
          )
    ) s WHERE d.waiting>s.free_slots`,
        [Math.min(radius, 1000)],
    );
    return rows;
}

// Share the sample between consumers. A failed sample falls back to FIFO.
export function pressureReader(pool: Pool, radius: number) {
    let until = 0;
    let sample: Promise<Pressure[]> | undefined;
    return () => {
        if (!sample || performance.now() >= until) {
            until = Infinity;
            sample = surgeSnapshot(pool, radius)
                .catch((error: unknown) => {
                    console.error("Surge sample failed", error);
                    return [];
                })
                .finally(() => {
                    until = performance.now() + 100;
                });
        }
        return sample;
    };
}
