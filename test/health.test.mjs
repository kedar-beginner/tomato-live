import assert from "node:assert/strict";
import test from "node:test";
import { buildApp } from "../dist/app.js";

test("GET /health returns the service status", async (t) => {
    const app = buildApp(false);

    t.after(() => app.close());

    const response = await app.inject({
        method: "GET",
        url: "/health",
    });

    assert.equal(response.statusCode, 200);

    assert.deepEqual(response.json(), {
        status: "ok",
        service: "tomato-live",
    });
});
