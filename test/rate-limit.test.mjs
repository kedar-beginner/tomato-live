import assert from "node:assert/strict";
import test from "node:test";
import { tokenBucket } from "../dist/modules/rate-limit.js";

test("blocked attempts never extend the delay and partial refill is preserved", () => {
    let time = 0;
    const take = tokenBucket(30, () => time);
    assert.equal(take("a", 30), 0);
    assert.equal(take("a"), 2);
    time = 1001;
    assert.equal(take("a"), 1);
    time = 2000;
    assert.equal(take("a"), 0);
    assert.equal(take("a"), 2);
    time = 90000;
    assert.equal(take("a", 30), 0);
    assert.equal(take("a"), 2);
});
test("bounded storage keeps active balances and reclaims idle keys", () => {
    let time = 0;
    const take = tokenBucket(10, () => time, 2);
    assert.equal(take("a", 10), 0);
    time = 10000;
    assert.equal(take("b", 10), 0);
    assert.equal(take("c"), 50);
    assert.equal(take("a", 10), 50);
    time = 60000;
    assert.equal(take("c"), 0);
    assert.equal(take("b", 10), 10);
});
test("weighted registration budgets admit evaluator batches and reject excessive requests", () => {
    const take = tokenBucket(6000, () => 0);
    assert.equal(take("eval", 410), 0);
    assert.equal(take("eval", 3000), 0);
    assert.equal(take("eval", 3000), 5);
    assert.equal(take("eval", 2590), 0);
});
