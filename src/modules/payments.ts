import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { transaction } from "../database/transaction.js";
import { ApiError } from "./auth.js";

const eventSchema = z.strictObject({
    id: z
        .string()
        .min(1)
        .max(255)
        .refine((id) => id.trim() === id && !id.includes("\0")),
    type: z.literal("payment.succeeded"),
    data: z.strictObject({
        order_id: z.uuid(),
        amount: z.number().int().positive().max(2147483647),
    }),
});

function authenticate(raw: Buffer, signature: unknown, secret: string) {
    const invalid = new ApiError(401, "INVALID_SIGNATURE", "Invalid or expired webhook signature");
    if (typeof signature !== "string") throw invalid;
    const match = /^t=([1-9]\d{0,11}),\s*v1=([a-fA-F0-9]{64})$/.exec(signature);
    if (!match?.[1] || !match[2]) throw invalid;
    const timestamp = match[1];
    if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) throw invalid;
    const expected = createHmac("sha256", secret)
        .update(timestamp + ".")
        .update(raw)
        .digest();
    if (!timingSafeEqual(expected, Buffer.from(match[2], "hex"))) throw invalid;
}

function parsePayment(raw: Buffer) {
    let payload: unknown;
    try {
        payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    } catch {
        throw new ApiError(400, "INVALID_PAYMENT", "Expected valid JSON");
    }
    const parsed = eventSchema.safeParse(payload);
    if (!parsed.success) throw new ApiError(400, "INVALID_PAYMENT", "Invalid payment event");
    return parsed.data;
}

export function registerPayments(api: FastifyInstance, pool: Pool, secret: string | undefined) {
    // Keep the raw byte parser local to the webhook. Other routes still receive JSON.
    api.register(function payments(routes, _options, complete) {
        routes.removeContentTypeParser("application/json");
        routes.addContentTypeParser(
            "application/json",
            { parseAs: "buffer" },
            (_request, body, done) => done(null, body),
        );
        routes.post("/api/payments/webhook", { bodyLimit: 65536 }, async (request) => {
            if (!secret?.trim())
                throw new ApiError(503, "PAYMENTS_UNAVAILABLE", "Webhook is not configured");
            if (!Buffer.isBuffer(request.body))
                throw new ApiError(415, "INVALID_CONTENT_TYPE", "Expected application/json");
            authenticate(request.body, request.headers["x-signature"], secret);
            const {
                id,
                data: { order_id, amount },
            } = parsePayment(request.body);
            return transaction(pool, async (db) => {
                // Use the same row lock as cancellation and restaurant acceptance.
                const { rows } = await db.query<{ total: number; status: string }>(
                    "SELECT total,status FROM orders WHERE id=$1 FOR UPDATE",
                    [order_id],
                );
                const order = rows[0];
                if (!order) throw new ApiError(404, "NO_ORDER", "Order not found");
                if (order.total !== amount)
                    throw new ApiError(
                        409,
                        "AMOUNT_MISMATCH",
                        "Payment amount differs from order total",
                    );
                if (order.status !== "PLACED")
                    throw new ApiError(409, "ORDER_NOT_PAYABLE", "Order cannot receive payment");
                // Unique constraints protect both event IDs and orders across all API instances.
                const saved = await db.query(
                    "INSERT INTO payments(event_id,order_id,amount) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
                    [id, order_id, amount],
                );
                if (saved.rowCount !== 1)
                    throw new ApiError(
                        409,
                        "DUPLICATE_PAYMENT",
                        "Event or order already processed",
                    );
                await db.query(
                    "INSERT INTO order_events(order_id,kind,details) VALUES ($1,'PAYMENT_SUCCEEDED',$2)",
                    [order_id, { event_id: id, amount }],
                );
                return { received: true, order_id };
            });
        });
        complete();
    });
}
