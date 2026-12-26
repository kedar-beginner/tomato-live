import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./order-fixture.mjs";

function limited(res) {
    assert.equal(res.statusCode, 429);
    assert.match(res.headers["retry-after"], /^[1-9][0-9]*$/);
    assert.equal(res.headers["cache-control"], "no-store");
    const { error } = res.json();
    assert.equal(error.code, "RATE_LIMITED");
    assert.ok(error.request_id && error.message);
}

test("concurrent rider bursts are isolated by authorized identity, independent of forwarding headers", async (t) => {
    const {
        app,
        riders: [a, b],
    } = await fixture(t);
    const ping = (rider, id = rider.id, i = 0) =>
        app.inject({
            method: "POST",
            url: "/api/riders/" + id + "/location",
            headers: { authorization: "Bearer " + rider.token, "x-forwarded-for": "192.0.2." + i },
            payload: { lat: 20, lng: 80 },
        });
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => ping(a, a.id, i)));
    assert(results.filter((r) => r.statusCode === 200).length >= 30);
    const blocked = results.filter((r) => r.statusCode !== 200);
    assert(blocked.length);
    blocked.forEach(limited);
    assert.equal((await ping(b, a.id)).statusCode, 403);
    assert.equal((await ping(b)).statusCode, 200);
    assert.equal((await app.inject({ url: "/health" })).statusCode, 200);
});
test("support exhaustion does not consume another customer or order budget", async (t) => {
    const {
        app,
        customers: [a, b],
        create,
    } = await fixture(t);
    const ask = (actor) =>
        app.inject({
            method: "POST",
            url: "/api/support/ask",
            headers: { authorization: "Bearer " + actor.token },
            payload: {},
        });
    const responses = await Promise.all(Array.from({ length: 40 }, () => ask(a)));
    assert(responses.some((r) => r.statusCode === 429));
    for (const r of responses) if (r.statusCode !== 400) limited(r);
    assert.equal((await ask(b)).statusCode, 400);
    assert.equal((await create(a)).statusCode, 201);
});
test("OpenAPI documents rate limits without changing payment and acceptance contracts", async (t) => {
    const { app } = await fixture(t);
    const { paths } = (await app.inject({ url: "/openapi.json" })).json();
    for (const path of [
        "/api/riders/{id}/location",
        "/api/orders",
        "/api/eval/actors",
        "/api/support/ask",
    ]) {
        const error = paths[path].post.responses[429];
        assert.equal(error.headers["Retry-After"].schema.minimum, 1);
    }
    for (const path of ["/api/payments/webhook", "/api/riders/{id}/offers/{offerId}/accept"])
        assert.equal(paths[path].post.responses[429], undefined);
});
