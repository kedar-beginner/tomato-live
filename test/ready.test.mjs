import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { buildApp } from "../dist/app.js";

test("readiness reflects database availability and shutdown closes the pool", async () => {
    const pool = new EventEmitter();

    let closed = false;

    pool.end = async () => {
        closed = true;
    };

    pool.query = async () => ({
        rows: [],
    });

    const app = buildApp(false, pool);

    try {
        const ready = await app.inject("/ready");

        assert.equal(ready.statusCode, 200);

        assert.deepEqual(ready.json(), {
            status: "ready",
        });

        pool.query = async () => {
            throw new Error("Database offline");
        };

        const unavailable = await app.inject("/ready");

        assert.equal(unavailable.statusCode, 503);

        assert.deepEqual(unavailable.json(), {
            status: "unavailable",
        });

        const health = await app.inject("/health");

        assert.equal(health.statusCode, 200);
    } finally {
        await app.close();
    }

    assert.equal(closed, true);
});
