import type { Pool, PoolClient } from "pg";

// Every query, including COMMIT or ROLLBACK, must use this same client.
export async function transaction<T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await pool.connect();
    let discard = false;
    try {
        await db.query("BEGIN");
        const value = await work(db);
        await db.query("COMMIT");
        return value;
    } catch (error) {
        try {
            await db.query("ROLLBACK");
        } catch {
            discard = true;
        }
        throw error;
    } finally {
        db.release(discard);
    }
}
