import { buildApp } from "./app.js";

const port = Number(process.env.PORT ?? "3000");

if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer from 1 to 65535");
}

const app = buildApp();

async function shutdown(signal: string) {
    app.log.info({ signal }, "Shutting down");

    await app.close();
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
        shutdown(signal).catch((err: unknown) => {
            app.log.error({ err }, "Shutdown failed");

            process.exitCode = 1;
        });
    });
}

await app.listen({
    host: "127.0.0.1",
    port,
});
