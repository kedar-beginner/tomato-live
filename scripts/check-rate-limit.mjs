import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

const base = new URL(process.argv[2] ?? "http://127.0.0.1:8080");
assert(base.protocol === "https:" || ["localhost", "127.0.0.1"].includes(base.hostname));
async function post(path, body, actor) {
    const response = await fetch(new URL(path, base), {
        method: "POST",
        headers: {
            "content-type": "application/json",
            ...(actor ? { authorization: "Bearer " + actor.token } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
        redirect: "error",
    });
    return {
        status: response.status,
        retry: Number(response.headers.get("retry-after")),
        body: await response.json(),
    };
}
const near = { lat: -22.1, lng: 133.2 };
const seeded = await post("/api/eval/actors", {
    riders: 2,
    restaurants: 0,
    customers: 0,
    near,
    rider_capacity: 1,
});
assert.equal(seeded.status, 200, "Evaluation seeding failed");
const [first, second] = seeded.body.riders;
const ping = (actor) => post("/api/riders/" + actor.id + "/location", near, actor);
const responses = await Promise.all(Array.from({ length: 40 }, () => ping(first)));
const allowed = responses.filter((r) => r.status === 200).length;
const blocked = responses.filter((r) => r.status === 429);
assert.equal(allowed + blocked.length, 40);
assert(allowed >= 30 && blocked.length > 0, "Expected the burst to exceed the rider budget");
for (const r of blocked) {
    assert.equal(r.body.error.code, "RATE_LIMITED");
    assert.ok(r.body.error.request_id);
    assert(Number.isInteger(r.retry) && r.retry >= 1 && r.retry <= 2);
}
assert.equal((await ping(second)).status, 200);
const wait = Math.max(...blocked.map((r) => r.retry));
console.log({ allowed, limited: blocked.length, retryAfterSeconds: wait, secondRider: 200 });
await sleep(wait * 1000 + 200);
assert.equal((await ping(first)).status, 200);
console.log("Rate limit, rider isolation and recovery passed");
