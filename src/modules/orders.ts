import { rateLimit } from "./rate-limit.js";
import { lockRoute } from "./batches.js";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../database/transaction.js";
import { ApiError, requireActor, type Actor } from "./auth.js";

const creation = z.strictObject({
    restaurant_id: z.uuid().toLowerCase(),
    total: z.number().int().positive().max(2147483647),
    delivery_location: z.strictObject({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
    }),
});
const transition = z.strictObject({
    status: z.enum(["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]),
});
type Target = z.infer<typeof transition>["status"];
type Receipt = { id: string; status: "PLACED" | Target; total: number };
type Order = Receipt & {
    customer_id: string;
    restaurant_id: string;
    rider_id: string | null;
    paid: boolean;
};

function orderId(params: unknown) {
    const parsed = z.object({ id: z.uuid() }).safeParse(params);
    if (!parsed.success) throw new ApiError(400, "INVALID_ID", "Expected an order UUID");
    return parsed.data.id;
}

export async function readOrder(db: Pool | PoolClient, id: string, actor: Actor) {
    const { rows } = await db.query<Order>(
        `
 SELECT o.id,o.status,o.total,o.customer_id,o.restaurant_id,
 EXISTS(SELECT 1 FROM payments WHERE order_id=o.id) AS paid,
 (SELECT rider_id FROM offers WHERE order_id=o.id AND state IN ('ASSIGNED','COMPLETED')
 ORDER BY created_at DESC LIMIT 1) AS rider_id
 FROM orders o WHERE o.id=$1`,
        [id],
    );
    const order = rows[0];
    if (
        !order ||
        !(
            actor.role === "admin" ||
            (actor.role === "customer" && actor.sub === order.customer_id) ||
            (actor.role === "restaurant" && actor.sub === order.restaurant_id) ||
            (actor.role === "rider" && actor.sub === order.rider_id)
        )
    )
        throw new ApiError(404, "NO_ORDER", "Order not found");
    return order;
}

function checkTransition(order: Order, target: Target, actor: Actor) {
    const allowed =
        target === "CANCELLED"
            ? actor.role !== "rider"
            : target === "ACCEPTED" || target === "READY"
              ? actor.role === "restaurant"
              : actor.role === "rider";
    if (!allowed) throw new ApiError(403, "FORBIDDEN", "Role cannot make this change");
    const from: Record<Target, string[]> = {
        ACCEPTED: ["PLACED"],
        READY: ["ACCEPTED"],
        PICKED_UP: ["READY"],
        DELIVERED: ["PICKED_UP"],
        CANCELLED: ["PLACED", "ACCEPTED"],
    };
    if (!from[target].includes(order.status))
        throw new ApiError(409, "INVALID_TRANSITION", "Illegal order transition");
    if (target === "ACCEPTED" && !order.paid)
        throw new ApiError(409, "PAYMENT_REQUIRED", "Payment must succeed first");
}

async function record(db: PoolClient, id: string, status: Receipt["status"], actor: Actor) {
    await db.query("INSERT INTO order_events(order_id,kind,details) VALUES ($1,'STATUS',$2)", [
        id,
        { status, actor_id: actor.sub },
    ]);
}

export function registerOrders(api: FastifyInstance, pool: Pool) {
    const limit = rateLimit(400);
    api.post("/api/orders", async (request, reply) => {
        const actor = await requireActor(request, "customer");
        limit(reply, actor.sub);
        const key = z.string().trim().min(1).max(200).safeParse(request.headers["idempotency-key"]);
        if (!key.success)
            throw new ApiError(
                400,
                "INVALID_KEY",
                "Idempotency-Key must contain 1 to 200 characters",
            );
        const input = creation.safeParse(request.body);
        if (!input.success)
            throw new ApiError(
                400,
                "INVALID_ORDER",
                "Expected restaurant_id, positive integer total and delivery_location",
            );
        const body = input.data;
        const { lat, lng } = body.delivery_location;
        const result = await transaction(pool, async (db) => {
            const inserted = await db.query<Receipt>(
                `
 INSERT INTO orders(customer_id,restaurant_id,destination,total,idem_key,original_body)
 SELECT $1,id,ST_SetSRID(ST_MakePoint($3,$4),4326)::geography,$5,$6,$7
 FROM actors WHERE id=$2 AND role='restaurant'
 ON CONFLICT (customer_id,idem_key) DO NOTHING RETURNING id,status,total`,
                [actor.sub, body.restaurant_id, lng, lat, body.total, key.data, body],
            );
            const row = inserted.rows[0];
            if (row) {
                await record(db, row.id, row.status, actor);
                return { code: 201, receipt: row };
            }
            // A fresh READ COMMITTED statement sees the winner after a concurrent insert.
            const previous = await db.query<{ id: string; total: number; matches: boolean }>(
                "SELECT id,total,original_body=$3::jsonb AS matches FROM orders WHERE customer_id=$1 AND idem_key=$2",
                [actor.sub, key.data, body],
            );
            const prior = previous.rows[0];
            if (!prior) throw new ApiError(404, "NO_RESTAURANT", "Restaurant not found");
            if (!prior.matches)
                throw new ApiError(
                    409,
                    "KEY_REUSED",
                    "Idempotency key already used for a different order",
                );
            return { code: 200, receipt: { id: prior.id, status: "PLACED", total: prior.total } };
        });
        return reply.code(result.code).send(result.receipt);
    });

    api.get("/api/orders/:id", async (request) => {
        const actor = await requireActor(request);
        return readOrder(pool, orderId(request.params), actor);
    });

    api.post("/api/orders/:id/status", async (request) => {
        const actor = await requireActor(request);
        const id = orderId(request.params);
        const input = transition.safeParse(request.body);
        if (!input.success)
            throw new ApiError(400, "INVALID_STATUS", "Expected a valid target status");
        const { status } = input.data;
        return transaction(pool, async (db) => {
            if (actor.role === "rider") await lockRoute(db, actor.sub);
            // Serialize state changes, then read payment and assignment after taking the lock.
            await db.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [id]);
            const order = await readOrder(db, id, actor);
            checkTransition(order, status, actor);
            await db.query("UPDATE orders SET status=$2 WHERE id=$1", [id, status]);
            if (status === "READY") await db.query("INSERT INTO jobs(order_id) VALUES ($1)", [id]);
            if (status === "DELIVERED") {
                const released = await db.query(
                    "UPDATE offers SET state='COMPLETED' WHERE order_id=$1 AND rider_id=$2 AND state='ASSIGNED'",
                    [id, actor.sub],
                );
                if (released.rowCount !== 1)
                    throw new ApiError(409, "NO_ASSIGNMENT", "Missing active assignment");
            }
            await record(db, id, status, actor);
            return { ...order, status };
        });
    });
}
