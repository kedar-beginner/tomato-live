import Fastify from "fastify";
import type { Pool } from "pg";

export function buildApp(logger = true, pool?: Pool) {
    const app = Fastify({ logger });

    app.get("/health", () => ({
        status: "ok",
        service: "tomato-live",
    }));

    if (pool) {
        pool.on("error", (err) => {
            app.log.error({ err }, "Idle database connection failed");
        });

        app.addHook("onClose", async () => {
            await pool.end();
        });
    }

    app.get("/ready", async (request, reply) => {
        if (pool) {
            try {
                await pool.query("SELECT PostGIS_Version()");

                return {
                    status: "ready",
                };
            } catch (err) {
                request.log.warn({ err }, "Database readiness check failed");
            }
        }

        return reply.code(503).send({
            status: "unavailable",
        });
    });

    return app;
}
