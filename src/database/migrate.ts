import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createPool } from "./pool.js";

const directory = new URL("../../migrations/", import.meta.url);
const files = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
if (!files.length || files.some((name) => !/^\d{3}_[a-z0-9_]+\.sql$/.test(name))) {
    throw new Error("Expected SQL files named 001_description.sql, 002_description.sql, ...");
}

const pool = createPool(process.env);
try {
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        // Serialize independent migration processes in this database.
        await client.query("SELECT pg_advisory_xact_lock(17301, 1)");
        await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
            name text PRIMARY KEY,
            checksum text NOT NULL,
            applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
        )`);
        const { rows } = await client.query<{ name: string; checksum: string }>(
            "SELECT name, checksum FROM schema_migrations ORDER BY name",
        );
        if (rows.length > files.length) throw new Error("Applied migration missing from disk");

        for (const [index, name] of files.entries()) {
            const sql = (await readFile(new URL(name, directory), "utf8")).replaceAll("\r\n", "\n");
            const checksum = createHash("sha256").update(sql).digest("hex");
            const previous = rows[index];
            if (previous) {
                if (previous.name !== name || previous.checksum !== checksum) {
                    throw new Error(
                        "Migration history differs at " + name + ". Restore applied files.",
                    );
                }
                continue;
            }
            await client.query(sql);
            await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [
                name,
                checksum,
            ]);
        }
        await client.query("COMMIT");
        console.log("Migrations applied:", files.length - rows.length);
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
} finally {
    await pool.end();
}
