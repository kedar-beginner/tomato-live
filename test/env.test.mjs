import assert from "node:assert/strict";
import test from "node:test";
import { parseEnv } from "../dist/config/env.js";

test("local defaults disable evaluation", () => {
    assert.deepEqual(parseEnv({}), {
        HOST: "127.0.0.1",
        PORT: 3000,
        ENABLE_EVAL: false,
    });
});

test("parses port and explicit evaluation settings", () => {
    const config = parseEnv({
        PORT: "5000",
        ENABLE_EVAL: "true",
    });

    assert.equal(config.PORT, 5000);
    assert.equal(config.ENABLE_EVAL, true);

    assert.equal(parseEnv({ ENABLE_EVAL: "false" }).ENABLE_EVAL, false);
});

test("rejects invalid configuration", () => {
    for (const PORT of ["", "0", "70000", "3.5", "abc", "1e3"]) {
        assert.throws(() => parseEnv({ PORT }), /PORT/);
    }

    assert.throws(() => parseEnv({ ENABLE_EVAL: "yes" }), /ENABLE_EVAL/);

    assert.throws(() => parseEnv({ HOST: "999.1.2.3" }), /HOST/);
});
