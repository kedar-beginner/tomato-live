import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../dist/app.js";
import { registerApi } from "../dist/api.js";

async function setup(t, enabled) {
    const app = buildApp(false);
    t.after(() => app.close());
    const routes = new Set();
    app.addHook("onRoute", ({ method, url }) => {
        if (url.startsWith("/api/") && method !== "HEAD")
            routes.add(method + " " + url.replace(/:(\w+)/g, "{$1}"));
    });
    registerApi(app, {}, enabled, randomUUID());
    await app.ready();
    return { app, routes };
}
test("Swagger UI loads locally at /docs with matching JSON and YAML specs", async (t) => {
    const { app } = await setup(t, true);
    for (const url of ["/docs", "/docs/"]) {
        const page = await app.inject({ url });
        assert.equal(page.statusCode, 200);
        assert.match(page.headers["content-type"], /text\/html/);
        assert.match(page.body, /swagger-ui-bundle.js/);
    }
    for (const url of ["/docs/static/swagger-ui-bundle.js", "/docs/static/swagger-ui.css"]) {
        const asset = await app.inject({ url });
        assert.equal(asset.statusCode, 200);
        assert.ok(asset.body.length > 1000);
    }
    const json = (await app.inject({ url: "/openapi.json" })).json();
    assert.equal(json.openapi, "3.0.3");
    assert.deepEqual((await app.inject({ url: "/docs/json" })).json(), json);
    assert.match((await app.inject({ url: "/docs/yaml" })).body, /Tomato Live/);
});
for (const enabled of [true, false])
    test("OpenAPI matches registered API routes with evaluation " + enabled, async (t) => {
        const { app, routes } = await setup(t, enabled);
        const spec = (await app.inject({ url: "/openapi.json" })).json();
        const documented = new Set(),
            ids = new Set();
        for (const [path, methods] of Object.entries(spec.paths)) {
            for (const [method, op] of Object.entries(methods)) {
                if (path.startsWith("/api/")) documented.add(method.toUpperCase() + " " + path);
                assert.ok(op.operationId && !ids.has(op.operationId));
                ids.add(op.operationId);
                assert.deepEqual(
                    op.parameters.filter((p) => p.in === "path").map((p) => p.name),
                    Array.from(path.matchAll(/\{(\w+)\}/g), (m) => m[1]),
                );
                assert.ok(op.responses["200"]);
            }
        }
        assert.deepEqual(documented, routes);
        assert.equal(Boolean(spec.paths["/api/eval/actors"]), enabled);
        for (const [, name] of JSON.stringify(spec).matchAll(/"#\/components\/schemas\/(\w+)"/g))
            assert.ok(spec.components.schemas[name]);
    });
test("OpenAPI specifies auth, both required headers, replay codes and SSE", async (t) => {
    const { app } = await setup(t, true);
    const { paths, security } = (await app.inject({ url: "/docs/json" })).json();
    assert.deepEqual(security, [{ bearerAuth: [] }]);
    const create = paths["/api/orders"].post;
    assert.ok(create.responses[201] && create.responses[409]);
    const webhook = paths["/api/payments/webhook"].post;
    assert.deepEqual(webhook.security, []);
    for (const [op, name] of [
        [create, "Idempotency-Key"],
        [webhook, "X-Signature"],
    ])
        assert.ok(op.parameters.some((p) => p.in === "header" && p.required && p.name === name));
    assert.ok(paths["/api/orders/{id}/track"].get.responses[200].content["text/event-stream"]);
});
