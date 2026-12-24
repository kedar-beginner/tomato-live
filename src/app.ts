import Fastify from "fastify";

export function buildApp(logger = true) {
    const app = Fastify({ logger });

    app.get("/health", () => ({
        status: "ok",
        service: "tomato-live",
    }));

    return app;
}
