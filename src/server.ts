import { buildApp } from "./app.js";
import { parseEnv } from "./config/env.js";

const config = parseEnv(process.env);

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
    host: config.HOST,
    port: config.PORT,
});
