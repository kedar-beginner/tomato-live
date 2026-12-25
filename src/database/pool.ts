import { Pool } from "pg";
import { z } from "zod";

const schema = z.object({
    POSTGRES_HOST: z.string().trim().min(1).default("127.0.0.1"),

    POSTGRES_PORT: z.coerce.number().int().min(1).max(65535).default(55432),

    POSTGRES_USER: z.string().min(1),

    POSTGRES_PASSWORD: z.string().min(1),

    POSTGRES_DB: z.string().min(1),
});

export function createPool(env: NodeJS.ProcessEnv) {
    const result = schema.safeParse(env);

    if (!result.success) {
        const fields = result.error.issues.map((issue) => issue.path.join("."));

        throw new Error("Invalid database settings: " + fields.join(", "));
    }

    const db = result.data;

    return new Pool({
        host: db.POSTGRES_HOST,
        port: db.POSTGRES_PORT,
        user: db.POSTGRES_USER,
        password: db.POSTGRES_PASSWORD,
        database: db.POSTGRES_DB,

        max: 10,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 2000,
        query_timeout: 5000,
    });
}
