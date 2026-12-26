import { rateLimit } from "./rate-limit.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { transaction } from "../database/transaction.js";
import { ApiError, requireActor } from "./auth.js";
import { snapshots, etaSeconds } from "./tracking.js";
import { chooseTool } from "./support-router.js";

const question = z.string().trim().min(1).max(500);
const body = z.union([
    z.strictObject({ order_id: z.uuid(), question }),
    z.strictObject({ order_id: z.uuid(), message: question }),
]);
const missing = () => new ApiError(404, "NO_ORDER", "Order not found");

async function facts(pool: Pool, id: string, owner: string | null) {
    return transaction(pool, async (db) => {
        await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
        const order = (await snapshots(db, [id], owner)).get(id);
        if (!order) throw missing();
        const { rows } = await db.query<{
            paid: boolean;
            expired: number;
            pending: boolean;
            attempts: number;
        }>(
            `
 SELECT EXISTS(SELECT 1 FROM payments WHERE order_id=$1) AS paid,
        (SELECT count(*)::int FROM offers WHERE order_id=$1 AND
          (state='EXPIRED' OR (state='PENDING' AND expires_at<=statement_timestamp()))) AS expired,
        EXISTS(SELECT 1 FROM offers WHERE order_id=$1 AND state='PENDING' AND expires_at>statement_timestamp()) AS pending,
        COALESCE((SELECT attempts FROM jobs WHERE order_id=$1),0) AS attempts`,
            [id],
        );
        const evidence = rows[0];
        if (!evidence) throw missing();
        return { order, evidence };
    });
}
type Facts = Awaited<ReturnType<typeof facts>>;

function classify({ order: o, evidence: e }: Facts) {
    if (o.status === "DELIVERED" || o.status === "CANCELLED") return "NONE";
    if (o.status === "PLACED") return e.paid ? "RESTAURANT_ACCEPTANCE_PENDING" : "PAYMENT_PENDING";
    if (o.status === "ACCEPTED") return "PREPARATION_PENDING";
    if (o.rider_id && !o.seen_at) return "RIDER_LOCATION_STALE";
    if (o.status === "PICKED_UP") return "UNKNOWN";
    if (o.rider_id) return "PICKUP_PENDING";
    if (e.pending) return "OFFER_PENDING";
    if (e.expired) return "OFFER_EXPIRED";
    return "AWAITING_DISPATCH";
}
const descriptions: Record<ReturnType<typeof classify>, string> = {
    NONE: "There is no active delivery.",
    RESTAURANT_ACCEPTANCE_PENDING: "Payment succeeded. The restaurant has yet to accept the order.",
    PAYMENT_PENDING: "Payment confirmation is still pending.",
    PREPARATION_PENDING: "The restaurant accepted your order and has yet to mark it ready.",
    RIDER_LOCATION_STALE:
        "The rider's live location is unavailable. The cause of any delay is unknown.",
    UNKNOWN: "The order is on its way. No specific cause for a delay is recorded.",
    PICKUP_PENDING: "A rider is assigned. Pickup is still pending.",
    OFFER_PENDING: "A delivery offer is waiting for a rider to accept.",
    OFFER_EXPIRED: "A rider offer expired. Your order is still awaiting assignment.",
    AWAITING_DISPATCH: "Your order is ready and awaiting a rider assignment.",
};

function getOrderTracking(f: Facts) {
    const o = f.order;
    const eta = etaSeconds(o);
    const location = o.seen_at ? { lat: o.lat, lng: o.lng, seen_at: o.seen_at } : null;
    const status =
        o.status === "DELIVERED"
            ? "Your order was delivered."
            : o.status === "CANCELLED"
              ? "Your order was cancelled."
              : descriptions[classify(f)];
    const arrival =
        eta === null || o.status === "DELIVERED"
            ? ""
            : " Estimated arrival in " + Math.max(1, Math.ceil(eta / 60)) + " min.";
    return {
        order_id: o.id,
        status: o.status,
        location,
        eta_seconds: eta,
        answer: status + arrival,
    };
}

function explainOrderDelay(f: Facts) {
    const result = getOrderTracking(f);
    const reason = classify(f);
    const extra =
        f.evidence.expired > 0 && !f.order.rider_id && f.order.status === "READY"
            ? " Expired offers so far: " + String(f.evidence.expired) + "."
            : "";
    return { ...result, delay_reason: reason, answer: result.answer + extra };
}
const tools = {
    async get_order_tracking(pool: Pool, id: string, owner: string) {
        return getOrderTracking(await facts(pool, id, owner));
    },
    async explain_order_delay(pool: Pool, id: string, owner: string) {
        return explainOrderDelay(await facts(pool, id, owner));
    },
};

export function registerSupport(api: FastifyInstance, pool: Pool) {
    const limit = rateLimit(30);
    api.post("/api/support/ask", async (request, reply) => {
        const actor = await requireActor(request, "customer");
        limit(reply, actor.sub);
        const parsed = body.safeParse(request.body);
        if (!parsed.success)
            throw new ApiError(
                400,
                "INVALID_QUESTION",
                "Expected order_id and a question of 1 to 500 characters",
            );
        const input = parsed.data;
        const id = input.order_id.toLowerCase();
        // Authorize before invoking a provider. Refresh facts after it returns, outside the network wait.
        const allowed = await pool.query("SELECT 1 FROM orders WHERE id=$1 AND customer_id=$2", [
            id,
            actor.sub,
        ]);
        if (!allowed.rowCount) throw missing();
        const route = await chooseTool("question" in input ? input.question : input.message);
        const data = await tools[route.name](pool, id, actor.sub);
        return { ...data, tool_calls: [route.name], router: route.router };
    });
    api.get("/api/admin/orders/:id/delay", async (request) => {
        await requireActor(request, "admin");
        const parsed = z.object({ id: z.uuid().toLowerCase() }).safeParse(request.params);
        if (!parsed.success) throw new ApiError(400, "INVALID_ID", "Expected an order UUID");
        const f = await facts(pool, parsed.data.id, null);
        return {
            order_id: f.order.id,
            status: f.order.status,
            delay_reason: classify(f),
            evidence: f.evidence,
            eta_seconds: etaSeconds(f.order),
        };
    });
}
