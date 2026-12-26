import { pressureReader } from "./modules/surge.js";
import { setTimeout as sleep } from "node:timers/promises";
import { createPool } from "./database/pool.js";
import { transaction } from "./database/transaction.js";
import { dispatchOne } from "./modules/dispatch.js";

const radius = Number(process.env.DISPATCH_RADIUS_METERS ?? 5000);
if (!Number.isFinite(radius) || radius <= 0) throw new Error("Invalid DISPATCH_RADIUS_METERS");
const pool = createPool(process.env);
pool.on("error", (error) => console.error("Idle worker connection failed", error));
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => {
        stopping = true;
    });

const pressure = pressureReader(pool, radius);
async function consume() {
    while (!stopping) {
        try {
            const snapshot = await pressure();
            const processed = await transaction(pool, (db) =>
                dispatchOne(db, radius, null, snapshot),
            );
            if (!processed) await sleep(200);
        } catch (error) {
            console.error("Dispatch transaction failed", error);
            await sleep(1000);
        }
    }
}

async function main() {
    console.log("Dispatch worker starting", { radiusMeters: radius });
    try {
        await Promise.all(Array.from({ length: 4 }, () => consume()));
    } finally {
        await pool.end();
    }
}
main().catch((error: unknown) => {
    console.error("Worker failed", error);
    process.exitCode = 1;
});
