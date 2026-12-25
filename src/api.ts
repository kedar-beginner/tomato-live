import { registerDocs } from "./openapi.js";
import jwt from "@fastify/jwt";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { registerErrors, requireActor } from "./modules/auth.js";
import { registerEvaluation } from "./modules/evaluation.js";
import { registerLocations } from "./modules/locations.js";
import { registerOffers } from "./modules/offers.js";
import { registerOrders } from "./modules/orders.js";
import { registerPayments } from "./modules/payments.js";
import { registerSupport } from "./modules/support.js";
import { registerTracking } from "./modules/tracking.js";

export function registerApi(
    app: FastifyInstance,
    pool: Pool,
    enableEval: boolean,
    secret: string | undefined,
    webhookSecret = process.env.WEBHOOK_SECRET,
) {
    if (!secret || secret.trim().length < 32)
        throw new Error("JWT_SECRET must contain at least 32 characters");
    registerErrors(app);
    registerDocs(app, enableEval);
    app.register(async (api) => {
        await api.register(jwt, {
            secret,
            sign: { algorithm: "HS256", expiresIn: "24h" },
            verify: { algorithms: ["HS256"] },
        });
        if (enableEval) registerEvaluation(api, pool);
        registerOrders(api, pool);
        registerLocations(api, pool);
        registerOffers(api, pool);
        registerPayments(api, pool, webhookSecret);
        registerTracking(api, pool);
        registerSupport(api, pool);

        api.get("/api/me", async (request) => {
            const actor = await requireActor(request);
            return { id: actor.sub, role: actor.role };
        });

        api.get("/api/admin/summary", async (request) => {
            await requireActor(request, "admin");
            const { rows } = await pool.query<{ status: string; count: number }>(
                "SELECT status, count(*)::int AS count FROM orders GROUP BY status ORDER BY status",
            );
            return { orders: rows };
        });
    });
}
