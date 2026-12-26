import { rateLimit } from "./rate-limit.js";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { transaction } from "../database/transaction.js";
import { ApiError, type Role } from "./auth.js";
import { z } from "zod";

const count = z.int().min(0).max(1000);
const input = z.strictObject({
    riders: count,
    restaurants: count,
    customers: count,
    near: z.strictObject({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
    }),
    rider_capacity: z.int().min(1).max(10),
});

export function registerEvaluation(app: FastifyInstance, pool: Pool) {
    const limit = rateLimit(6000);
    app.post("/api/eval/actors", async (request, reply) => {
        const parsed = input.safeParse(request.body);
        if (!parsed.success) {
            throw new ApiError(
                400,
                "INVALID_ACTORS",
                "Invalid actor counts, coordinates or capacity",
            );
        }
        const { riders, restaurants, customers, near, rider_capacity } = parsed.data;

        limit(reply, "evaluation", Math.max(10, riders + restaurants + customers));
        return transaction(pool, async (db) => {
            // This public test hook can never mint an admin.
            async function create(role: Exclude<Role, "admin">, n: number) {
                const { rows } = await db.query<{ id: string }>(
                    `
                    INSERT INTO actors(role,home)
                    SELECT $1, ST_SetSRID(ST_MakePoint($2,$3),4326)::geography
                    FROM generate_series(1,$4::integer)
                    RETURNING id`,
                    [role, near.lng, near.lat, n],
                );
                return rows.map(({ id }) => ({ id, token: app.jwt.sign({ sub: id, role }) }));
            }

            const poolRiders = await create("rider", riders);
            const ids = poolRiders.map(({ id }) => id);
            await db.query(
                `
                INSERT INTO rider_slots(rider_id,slot_no)
                SELECT r.id,s.slot FROM unnest($1::uuid[]) AS r(id)
                CROSS JOIN generate_series(1,$2::int) AS s(slot)`,
                [ids, rider_capacity],
            );
            const shops = await create("restaurant", restaurants);
            const buyers = await create("customer", customers);

            // Seed the initial ping just before commit. Subsequent pings refresh seen_at.
            await db.query(
                `
                INSERT INTO positions(rider_id,point)
                SELECT id,home FROM actors WHERE id=ANY($1::uuid[])`,
                [ids],
            );

            return {
                riders: poolRiders.map((rider) => ({ ...rider, capacity: rider_capacity })),
                restaurants: shops,
                customers: buyers,
            };
        });
    });
}
