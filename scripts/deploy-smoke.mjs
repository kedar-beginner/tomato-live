import assert from "node:assert/strict";
import { createHmac, randomUUID, randomInt } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const base = new URL(process.argv[2] ?? "http://127.0.0.1:8080");
const batch = process.argv.includes("--batch");
const flow = batch || process.argv.includes("--flow");
async function request(path, actor, body, headers = {}) {
    const response = await fetch(new URL(path, base), {
        method: body === undefined ? "GET" : "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: {
            ...(actor ? { authorization: "Bearer " + actor.token } : {}),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
            ...headers,
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
    });
    assert.ok(response.ok, path + " returned " + response.status);
    return response.json();
}

assert.equal((await request("/health")).status, "ok");
assert.equal((await request("/ready")).status, "ready");
const docs = await fetch(new URL("/docs", base), { signal: AbortSignal.timeout(10000) });
assert.equal(docs.status, 200);
assert.match(await docs.text(), /swagger-ui-bundle/);
const spec = await request("/openapi.json");
assert.ok(spec.paths["/api/orders/{id}/track"]?.get);
console.log("Health, readiness, Swagger UI and OpenAPI passed");
if (!flow) process.exit(0);

const secret = process.env.WEBHOOK_SECRET;
assert.ok(secret, "Set WEBHOOK_SECRET for --flow");
assert.ok(spec.paths["/api/eval/actors"], "Enable evaluation for --flow");
// Vary the pickup so previous smoke riders are farther from this restaurant.
const near = { lat: 26.1 + randomInt(100000) / 1e6, lng: 91.6 + randomInt(100000) / 1e6 };
const {
    customers: [buyer],
    restaurants: [shop],
    riders: [rider],
} = await request("/api/eval/actors", null, {
    riders: 1,
    restaurants: 1,
    customers: 1,
    near,
    rider_capacity: 2,
});
const riderPath = "/api/riders/" + rider.id;
await request(riderPath + "/location", rider, near);
async function assign(offset) {
    const order = await request(
        "/api/orders",
        buyer,
        {
            restaurant_id: shop.id,
            total: 15000,
            delivery_location: { ...near, lat: near.lat + offset },
        },
        { "Idempotency-Key": randomUUID() },
    );
    assert.equal(order.status, "PLACED");
    const path = "/api/orders/" + order.id;
    const raw = JSON.stringify({
        id: randomUUID(),
        type: "payment.succeeded",
        data: { order_id: order.id, amount: order.total },
    });
    const ts = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", secret)
        .update(ts + "." + raw)
        .digest("hex");
    await request("/api/payments/webhook", null, raw, {
        "X-Signature": "t=" + ts + ",v1=" + signature,
    });
    async function change(actor, status) {
        assert.equal((await request(path + "/status", actor, { status })).status, status);
    }
    await change(shop, "ACCEPTED");
    await change(shop, "READY");
    const start = Date.now();
    let offer;
    while (Date.now() - start < 15000) {
        const result = await request(riderPath + "/offers", rider);
        offer = result.offers.find((o) => o.order_id === order.id);
        if (offer) break;
        await sleep(200);
    }
    assert.ok(offer, "No offer within 15 seconds. Inspect worker logs.");
    console.log("Observed offer after", Date.now() - start, "ms");
    await request(riderPath + "/offers/" + offer.offer_id + "/accept", rider, {});
    return { order, path, change };
}
const { order, path, change } = await assign(0.01);
if (batch) {
    const second = await assign(0.005);
    const list = async () => (await request(riderPath + "/batches", rider)).batches;
    const plans = await list();
    assert.equal(plans.length, 1);
    assert.deepEqual(
        plans[0].stops.map((s) => s.order_id),
        [second.order.id, order.id],
    );
    console.log(
        "Verified shared pickup and ordered stops",
        plans[0].batch_id,
        plans[0].distance_m,
        "m",
    );
    await change(rider, "PICKED_UP");
    await second.change(rider, "PICKED_UP");
    await request(riderPath + "/location", rider, { ...near, lat: near.lat + 0.005 });
    await second.change(rider, "DELIVERED");
    assert.deepEqual(await list(), []);
    await request(riderPath + "/location", rider, { ...near, lat: near.lat + 0.01 });
    await change(rider, "DELIVERED");
    for (const url of [path, second.path])
        assert.equal((await request(url, buyer)).status, "DELIVERED");
    console.log("Both deliveries verified and route closed");
    process.exit(0);
}
await change(rider, "PICKED_UP");
const track = await fetch(new URL(path + "/track", base), {
    headers: { authorization: "Bearer " + buyer.token },
    signal: AbortSignal.timeout(8000),
});
assert.equal(track.status, 200);
assert.match(track.headers.get("content-type") ?? "", /text\/event-stream/);
const reader = track.body.pipeThrough(new TextDecoderStream()).getReader();
let buffer = "";
async function next() {
    while (true) {
        const i = buffer.indexOf("\n\n");
        if (i >= 0) {
            const line = buffer.slice(0, i);
            buffer = buffer.slice(i + 2);
            if (line.startsWith("data: ")) return JSON.parse(line.slice(6));
            continue;
        }
        const { done, value } = await reader.read();
        assert.ok(!done, "SSE ended early");
        buffer += value;
    }
}
try {
    const first = await next();
    assert.equal(first.status, "PICKED_UP");
    assert.equal(first.rider_id, rider.id);
    assert.ok(first.eta_seconds > 0);
    await request(riderPath + "/location", rider, { ...near, lat: near.lat + 0.009 });
    const second = await next();
    assert.ok(Number.isFinite(second.eta_seconds) && second.eta_seconds < first.eta_seconds);
    const support = await request("/api/support/ask", buyer, {
        order_id: order.id,
        question: "Where is my order?",
    });
    assert.equal(support.status, "PICKED_UP");
    assert.equal(support.eta_seconds, second.eta_seconds);
    await change(rider, "DELIVERED");
    assert.equal((await next()).status, "DELIVERED");
} finally {
    await reader.cancel();
}
assert.equal((await request(path, buyer)).status, "DELIVERED");
console.log(
    "Signed payment, dispatch, acceptance, SSE movement, support and delivery passed",
    order.id,
);
