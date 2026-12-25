// Local operator command. Never expose this through HTTP or include its output in logs.
import Fastify from "fastify";
import jwt from "@fastify/jwt";
import { createPool } from "../dist/database/pool.js";

const secret = process.env.JWT_SECRET;
if (!secret || secret.trim().length < 32) throw new Error("Set JWT_SECRET first");
const pool = createPool(process.env);
const app = Fastify();
try {
    await app.register(jwt, { secret, sign: { algorithm: "HS256", expiresIn: "1h" } });
    const { rows } = await pool.query("INSERT INTO actors(role) VALUES ('admin') RETURNING id");
    process.stdout.write(app.jwt.sign({ sub: rows[0].id, role: "admin" }) + "\n");
} finally {
    await app.close();
    await pool.end();
}
