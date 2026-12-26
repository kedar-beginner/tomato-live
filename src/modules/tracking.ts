import type { ServerResponse } from "node:http";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { ApiError, requireActor } from "./auth.js";

type Snapshot = {
    id: string;
    customer_id: string;
    status: string;
    total: number;
    rider_id: string | null;
    lat: number | null;
    lng: number | null;
    seen_at: Date | null;
    meters: number | null;
    needs_pickup: boolean;
    status_history: string[];
};
type Subscriber = {
    id: string;
    owner: string;
    expires: number;
    stream: ServerResponse;
    last: string;
    sentAt: number;
};

const path = z.object({ id: z.uuid().toLowerCase() });

// A single statement sees assignment, position and status at the same instant.
// Only active assignments with a recent ping can expose a rider position.
export async function snapshots(
    pool: Pool | PoolClient,
    ids: string[],
    owner: string | null = null,
) {
    const { rows } = await pool.query<Snapshot>(
        `
    SELECT o.id,o.customer_id,o.total,o.status,f.rider_id,p.seen_at,
           ST_Y(p.point::geometry) AS lat,ST_X(p.point::geometry) AS lng,
           (o.status='READY' OR partner.status='READY') IS TRUE AS needs_pickup,
           CASE WHEN o.status IN ('READY','PICKED_UP') THEN
             CASE WHEN o.status='READY' OR partner.status='READY'
               THEN ST_Distance(p.point,a.home) ELSE 0 END
             + ST_Distance(CASE WHEN o.status='READY' OR partner.status='READY'
                                THEN a.home ELSE p.point END,
                           CASE WHEN route.details->>'stop'='2' AND partner.id IS NOT NULL
                                THEN partner.destination ELSE o.destination END)
             + CASE WHEN route.details->>'stop'='2' AND partner.id IS NOT NULL
                    THEN ST_Distance(partner.destination,o.destination) ELSE 0 END
           END AS meters,
           ARRAY(SELECT details->>'status' FROM order_events e
                 WHERE e.order_id=o.id AND e.kind='STATUS' ORDER BY e.id) AS status_history
    FROM orders o JOIN actors a ON a.id=o.restaurant_id
    LEFT JOIN offers f ON f.order_id=o.id AND f.state='ASSIGNED'
    LEFT JOIN order_events route ON route.order_id=o.id AND route.kind='BATCH_PLANNED'
    LEFT JOIN orders partner ON partner.id=(route.details->>'partner')::uuid
         AND partner.status IN ('READY','PICKED_UP')
    LEFT JOIN positions p ON p.rider_id=f.rider_id
         AND p.seen_at>statement_timestamp()-interval '60 seconds'
    WHERE o.id=ANY($1::uuid[]) AND ($2::uuid IS NULL OR o.customer_id=$2)`,
        [ids, owner],
    );
    return new Map(rows.map((row) => [row.id, row]));
}

export function etaSeconds(row: Snapshot) {
    // Estimate 20 km/h with a 1.25 road detour factor and a minute for pickup.
    return row.status === "DELIVERED"
        ? 0
        : row.meters === null
          ? null
          : Math.ceil((row.meters * 1.25 * 3600) / 20000) + (row.needs_pickup ? 60 : 0);
}

function serialize(row: Snapshot) {
    return JSON.stringify({
        type: "tracking",
        order_id: row.id,
        id: row.id,
        status: row.status,
        total: row.total,
        status_history: row.status_history,
        rider_id: row.rider_id,
        location: row.seen_at ? { lat: row.lat, lng: row.lng, seen_at: row.seen_at } : null,
        eta_seconds: etaSeconds(row),
    });
}

export function registerTracking(api: FastifyInstance, pool: Pool) {
    const clients = new Set<Subscriber>();
    let busy = false;
    let closing = false;

    function finish(client: Subscriber) {
        clients.delete(client);
        client.stream.end();
    }

    function send(client: Subscriber, row: Snapshot | undefined) {
        const stream = client.stream;
        if (stream.destroyed || stream.writableEnded) {
            clients.delete(client);
            return;
        }
        if (!row || row.customer_id !== client.owner || Date.now() >= client.expires) {
            finish(client);
            return;
        }
        const data = serialize(row);
        const changed = data !== client.last;
        if (!changed && Date.now() - client.sentAt < 15000) return;
        if (!stream.write(changed ? "data: " + data + "\n\n" : ": heartbeat\n\n")) {
            // Bound memory for stalled clients. Reconnecting always fetches a fresh snapshot.
            clients.delete(client);
            stream.destroy();
            return;
        }
        client.last = data;
        client.sentAt = Date.now();
        if (row.status === "DELIVERED" || row.status === "CANCELLED") finish(client);
    }

    async function refresh() {
        if (busy || closing || !clients.size) return;
        busy = true;
        const batch = [...clients];
        try {
            const rows = await snapshots(pool, [...new Set(batch.map((c) => c.id))]);
            for (const client of batch) if (clients.has(client)) send(client, rows.get(client.id));
        } catch (error) {
            api.log.error({ err: error }, "Tracking refresh failed");
            for (const client of batch) if (clients.has(client)) finish(client);
        } finally {
            busy = false;
        }
    }
    // One batched read per API instance, independent of the number of viewers per order.
    const timer = setInterval(() => {
        void refresh();
    }, 400).unref();
    api.addHook("preClose", function (done) {
        closing = true;
        clearInterval(timer);
        for (const client of clients) finish(client);
        done();
    });

    api.get("/api/orders/:id/track", async (request, reply) => {
        const actor = await requireActor(request, "customer");
        const parsed = path.safeParse(request.params);
        if (!parsed.success) throw new ApiError(400, "INVALID_ID", "Expected an order UUID");
        const { id } = parsed.data;
        const first = (await snapshots(pool, [id], actor.sub)).get(id);
        if (!first) throw new ApiError(404, "NO_ORDER", "Order not found");
        if (closing) throw new ApiError(503, "SHUTTING_DOWN", "Server shutting down");
        reply.hijack();
        const stream = reply.raw;
        if (stream.destroyed) return;
        stream.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-store, no-transform",
            "X-Accel-Buffering": "no",
        });
        const client: Subscriber = {
            id,
            owner: actor.sub,
            expires: actor.exp * 1000,
            stream,
            last: "",
            sentAt: 0,
        };
        clients.add(client);
        const remove = () => {
            clients.delete(client);
        };
        stream.once("close", remove);
        stream.once("error", remove);
        send(client, first);
    });
}
