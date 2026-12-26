import assert from "node:assert/strict";
import { createHmac, randomUUID, randomInt } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const base = new URL(process.argv[2] ?? "http://127.0.0.1:8080");
assert(
    ["127.0.0.1", "localhost"].includes(base.hostname) ||
        base.protocol === "https:",
    "Use HTTPS outside localhost",
);
const count = Number(process.argv[3] ?? 200);
assert([20, 200, 300].includes(count), "Choose 20, 200 or 300 orders");
const surge = process.argv.includes("--surge");
const secret = process.env.WEBHOOK_SECRET;
assert(secret, "Set WEBHOOK_SECRET");
const run = randomUUID();
console.log("Run", run, "on", base.origin, "orders", count);
let requests = 0,
    pings = 0,
    ready = 0,
    delivered = 0,
    failures = 0;
const orders = new Map(),
    seen = new Set(),
    observed = [],
    assigned = [];
const now = () => performance.now();
// Bound socket fan-out when timers coincide. Queueing counts toward the deadline.
const waiting = [];
let slots = 16;
async function request(...args) {
    if (slots > 0) slots--;
    else await new Promise((resolve) => waiting.push(resolve));
    try {
        return await send(...args);
    } finally {
        if (waiting.length) waiting.shift()();
        else slots++;
    }
}
async function send(path, actor, body, headers = {}) {
    requests++;
    const res = await fetch(new URL(path, base), {
        method: body === undefined ? "GET" : "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: {
            ...(actor ? { authorization: "Bearer " + actor.token } : {}),
            ...(body === undefined
                ? {}
                : { "content-type": "application/json" }),
            ...headers,
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
    });
    if (!res.ok) {
        await res.body.cancel();
        throw Error(path + " HTTP " + res.status);
    }
    return res.json();
}
// Separate successive fleets so earlier riders cannot intercept fresh offers.
const near = { lat: randomInt(150, 250) / 10, lng: randomInt(750, 850) / 10 };
const { customers, restaurants, riders } = await request(
    "/api/eval/actors",
    null,
    {
        customers: count,
        restaurants: 10,
        riders: 100,
        near,
        rider_capacity: 2,
    },
);
assert.equal(riders.length, 100);
assert.equal(customers.length, count);
assert.equal(restaurants.length, 10);
const start = now(),
    deadline = start + 120000;
let stopped = false;
const running = () => !stopped && now() < deadline && delivered < count;
const jobs = new Set();
function launch(fn) {
    const task = fn()
        .catch((e) => {
            failures++;
            if (failures <= 5) console.error(e.message, e.cause?.code ?? "");
        })
        .finally(() => jobs.delete(task));
    jobs.add(task);
}
async function change(id, actor, status) {
    const receipt = await request("/api/orders/" + id + "/status", actor, {
        status,
    });
    assert.equal(receipt.status, status);
}
async function place(i) {
    const buyer = customers[i],
        shop = restaurants[surge ? 0 : i % restaurants.length];
    const { id, total, status } = await request(
        "/api/orders",
        buyer,
        {
            restaurant_id: shop.id,
            total: 15000 + i,
            delivery_location: {
                ...near,
                lat: near.lat + 0.001 + (i % 10) * 0.0001,
            },
        },
        { "Idempotency-Key": run + "-" + i },
    );
    assert.equal(status, "PLACED");
    assert(!orders.has(id), "Duplicate order ID");
    const order = { buyer };
    orders.set(id, order);
    const raw = JSON.stringify({
        id: randomUUID(),
        type: "payment.succeeded",
        data: { order_id: id, amount: total },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", secret)
        .update(ts + "." + raw)
        .digest("hex");
    await request("/api/payments/webhook", null, raw, {
        "X-Signature": "t=" + ts + ",v1=" + sig,
    });
    await change(id, shop, "ACCEPTED");
    order.sent = now();
    await change(id, shop, "READY");
    ready++;
}
async function deliver(rider, offer, order) {
    const id = offer.order_id;
    observed.push(now() - order.sent);
    const result = await request(
        "/api/riders/" + rider.id + "/offers/" + offer.offer_id + "/accept",
        rider,
        {},
    );
    assert.equal(result.order_id, id);
    assert.equal(result.status, "ASSIGNED");
    assert(!order.owner, "Two accepted offers for " + id);
    order.owner = rider.id;
    assigned.push(now() - order.sent);
    await change(id, rider, "PICKED_UP");
    await sleep(7000);
    await change(id, rider, "DELIVERED");
    const final = await request("/api/orders/" + id, order.buyer);
    assert.equal(final.status, "DELIVERED");
    assert.equal(final.rider_id, rider.id);
    order.done = now();
    delivered++;
}
function tick(period, offset, work) {
    async function loop() {
        let next = start + offset;
        while (running()) {
            await sleep(Math.max(0, next - now()));
            if (!running()) break;
            await work();
            next += period;
            if (next < now()) next = now() + period;
        }
    }
    launch(loop);
}
riders.forEach((rider, i) => {
    const path = "/api/riders/" + rider.id;
    tick(5000, i * 50, async () => {
        const angle = i * 2.4 + (now() - start) / 18000;
        const radius = 0.0002 + (i % 20) * 0.00005;
        await request(path + "/location", rider, {
            lat: near.lat + (surge ? 0.014 : 0) + radius * Math.sin(angle),
            lng: near.lng + radius * Math.cos(angle),
        });
        pings++;
    });
    tick(2500, i * 25, async () => {
        const { offers } = await request(path + "/offers", rider);
        assert(offers.length <= rider.capacity, "Inbox exceeds capacity");
        for (const offer of offers) {
            const order = orders.get(offer.order_id);
            if (!order || seen.has(offer.offer_id)) continue;
            seen.add(offer.offer_id);
            launch(() => deliver(rider, offer, order));
        }
    });
});
const waves = count === 20 ? 1 : 10;
for (let wave = 0; wave < waves && running(); wave++) {
    await sleep(Math.max(0, start + 5100 + wave * 10000 - now()));
    if (!running() || failures) break;
    for (let j = 0; j < count / waves; j++)
        launch(() => place((wave * count) / waves + j));
    console.log(
        "Wave",
        wave + 1,
        "of",
        waves,
        "delivered",
        delivered,
        "pings",
        pings,
    );
}
while (running() && !failures) await sleep(100);
stopped = true;
while (jobs.size) await Promise.all([...jobs]);
function stats(samples) {
    samples.sort((a, b) => a - b);
    const quantile = (q) =>
        samples.length
            ? Math.round(samples[Math.ceil(q * samples.length) - 1])
            : null;
    return {
        samples: samples.length,
        p50: quantile(0.5),
        p95: quantile(0.95),
        p99: quantile(0.99),
        max: quantile(1),
    };
}
const verifiedInWindow = [...orders.values()].filter(
    (o) => o.done <= deadline,
).length;
const elapsedMs = Math.ceil(
    Math.max(0, ...[...orders.values()].map((o) => (o.done ?? start) - start)),
);
const passed =
    failures === 0 &&
    ready === count &&
    assigned.length === count &&
    verifiedInWindow === count;
console.log(
    JSON.stringify(
        {
            run,
            count,
            surge,
            requests,
            pings,
            ready,
            delivered,
            verifiedInWindow,
            failures,
            lastVerifiedMs: elapsedMs,
            readyRequestToObservedOfferMs: stats(observed),
            readyRequestToAcceptedMs: stats(assigned),
            passed,
        },
        null,
        2,
    ),
);
if (!passed) process.exitCode = 1;
