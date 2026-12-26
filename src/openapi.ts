import swagger from "@fastify/swagger";
import swaggerUI from "@fastify/swagger-ui";
import type { FastifyInstance } from "fastify";
import type { OpenAPIV3 as O } from "openapi-types";

type Shape = O.SchemaObject | O.ReferenceObject;
const str: O.SchemaObject = { type: "string" };
const uuid: O.SchemaObject = { type: "string", format: "uuid" };
const bool: O.SchemaObject = { type: "boolean" };
const date: O.SchemaObject = { type: "string", format: "date-time" };
const integer = (minimum = 0, maximum = 2147483647): O.SchemaObject => ({
    type: "integer",
    minimum,
    maximum,
});
const amount: O.SchemaObject = {
    ...integer(1),
    description: "Integer minor currency units",
    example: 15000,
};
const array = (items: Shape): O.SchemaObject => ({ type: "array", items });
const choice = (...values: string[]): O.SchemaObject => ({ type: "string", enum: values });
const obj = (properties: Record<string, Shape>, optional: string[] = []): O.SchemaObject => ({
    type: "object",
    additionalProperties: false,
    properties,
    required: Object.keys(properties).filter((k) => !optional.includes(k)),
});
const ref = (name: string): O.ReferenceObject => ({ $ref: "#/components/schemas/" + name });
const coordinate = {
    lat: { type: "number", minimum: -90, maximum: 90, example: 26.18 },
    lng: { type: "number", minimum: -180, maximum: 180, example: 91.69 },
} as const;
const target = ["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"];
const status = choice("PLACED", ...target);
const receipt = { id: uuid, status, total: amount };
const actor = { id: uuid, token: str };
const capacity = integer(1, 10);
const offer = { offer_id: uuid, order_id: uuid };
const location: O.SchemaObject = { ...obj({ ...coordinate, seen_at: date }), nullable: true };
const eta: O.SchemaObject = {
    ...integer(),
    nullable: true,
    description: "Remaining delivery time in seconds when available",
};
const reason = choice(
    "NONE",
    "PAYMENT_PENDING",
    "RESTAURANT_ACCEPTANCE_PENDING",
    "PREPARATION_PENDING",
    "AWAITING_DISPATCH",
    "OFFER_PENDING",
    "OFFER_EXPIRED",
    "PICKUP_PENDING",
    "RIDER_LOCATION_STALE",
    "UNKNOWN",
);
const question: O.SchemaObject = {
    type: "string",
    minLength: 1,
    maxLength: 500,
    example: "Why is my order late?",
};
const schemas: Record<string, Shape> = {
    Error: obj({ error: obj({ code: str, message: str, request_id: str }) }),
    Point: obj(coordinate),
    Receipt: obj(receipt),
    Order: obj({
        ...receipt,
        customer_id: uuid,
        restaurant_id: uuid,
        rider_id: { ...uuid, nullable: true },
        paid: bool,
    }),
    Tracking: obj({
        ...receipt,
        type: choice("tracking"),
        order_id: uuid,
        status_history: array(status),
        rider_id: { ...uuid, nullable: true },
        location,
        eta_seconds: eta,
    }),
    Support: obj(
        {
            order_id: uuid,
            status,
            location,
            eta_seconds: eta,
            answer: str,
            delay_reason: reason,
            router: choice("local", "provider"),
            tool_calls: array(choice("get_order_tracking", "explain_order_delay")),
        },
        ["delay_reason"],
    ),
    Delay: obj({
        order_id: uuid,
        status,
        delay_reason: reason,
        eta_seconds: eta,
        evidence: obj({ paid: bool, expired: integer(), pending: bool, attempts: integer() }),
    }),
};

const json = (schema: Shape) => ({ "application/json": { schema } });
const response = (description: string, schema: Shape): O.ResponseObject => ({
    description,
    content: json(schema),
});
const header = (name: string, schema: Shape, description: string): O.ParameterObject => ({
    name,
    in: "header",
    required: true,
    schema,
    description,
});
const errors: Record<number, string> = {
    400: "Invalid request",
    401: "Authentication or signature failed",
    403: "Role or rider identity denied",
    404: "Resource missing or inaccessible",
    409: "Conflict with current state, key, payment or deadline",
    413: "Body too large",
    415: "Unsupported content type",
    503: "Service unavailable",
};

export function specification(evalEnabled: boolean): O.Document {
    const paths: O.PathsObject = {};
    function route(
        method: "get" | "post",
        path: string,
        tag: string,
        operationId: string,
        summary: string,
        result: Shape,
        options: {
            description?: string;
            public?: boolean;
            body?: Shape;
            header?: O.ParameterObject;
            errors?: number[];
            stream?: boolean;
            created?: boolean;
        } = {},
    ) {
        const parameters: O.ParameterObject[] = Array.from(
            path.matchAll(/\{(\w+)\}/g),
            (match) => ({ name: match[1] ?? "id", in: "path", required: true, schema: uuid }),
        );
        if (options.header) parameters.push(options.header);
        const responses: O.ResponsesObject = {
            "200": options.stream
                ? {
                      description: "SSE stream. Each data field contains a Tracking snapshot.",
                      content: {
                          "text/event-stream": {
                              schema: { type: "string" },
                              example:
                                  'data: {"type":"tracking","id":"00000000-0000-4000-8000-000000000001","order_id":"00000000-0000-4000-8000-000000000001","total":15000,"status":"PLACED","status_history":["PLACED"],"location":null,"rider_id":null,"eta_seconds":null}\\n\\n'.replaceAll(
                                      "\\n",
                                      "\n",
                                  ),
                          },
                      },
                  }
                : response(options.created ? "Replay of the original receipt" : "Success", result),
            default: response("Request failed", ref("Error")),
        };
        if (options.created) responses["201"] = response("Order created", result);
        for (const code of [...(options.public ? [] : [401, 403]), ...(options.errors ?? [])])
            responses[String(code)] = response(errors[code] ?? "Error", ref("Error"));
        if (options.errors?.includes(429)) {
            responses["429"] = {
                ...response(
                    "Request budget exhausted. Retry after the indicated delay.",
                    ref("Error"),
                ),
                headers: {
                    "Retry-After": { description: "Delay in whole seconds", schema: integer(1) },
                },
            };
        }
        const item = (paths[path] ??= {});
        item[method] = {
            operationId,
            tags: [tag],
            summary,
            description: options.description,
            parameters,
            responses,
            ...(options.public ? { security: [] } : {}),
            ...(options.body
                ? { requestBody: { required: true, content: json(options.body) } }
                : {}),
        };
    }
    route(
        "get",
        "/health",
        "Service",
        "health",
        "Check liveness",
        obj({ status: choice("ok"), service: str }),
        { public: true },
    );
    route(
        "get",
        "/ready",
        "Service",
        "ready",
        "Check PostgreSQL and PostGIS",
        obj({ status: choice("ready") }),
        { public: true },
    );
    const ready = paths["/ready"]?.get;
    if (ready)
        ready.responses["503"] = response(
            "Database unavailable",
            obj({ status: choice("unavailable") }),
        );
    if (evalEnabled) {
        const count = integer(0, 1000);
        route(
            "post",
            "/api/eval/actors",
            "Evaluation",
            "seedActors",
            "Create test actors and bearer tokens",
            obj({
                riders: array(obj({ ...actor, capacity })),
                restaurants: array(obj(actor)),
                customers: array(obj(actor)),
            }),
            {
                public: true,
                errors: [400, 429],
                body: {
                    ...obj({
                        riders: count,
                        restaurants: count,
                        customers: count,
                        near: ref("Point"),
                        rider_capacity: capacity,
                    }),
                    example: {
                        riders: 2,
                        restaurants: 1,
                        customers: 1,
                        near: { lat: 26.18, lng: 91.69 },
                        rider_capacity: 2,
                    },
                },
            },
        );
    }
    route(
        "get",
        "/api/me",
        "Service",
        "me",
        "Inspect bearer identity",
        obj({ id: uuid, role: choice("customer", "restaurant", "rider", "admin") }),
    );
    route(
        "post",
        "/api/orders",
        "Orders",
        "createOrder",
        "Customer · Place an order",
        ref("Receipt"),
        {
            created: true,
            errors: [400, 404, 409, 429],
            header: header(
                "Idempotency-Key",
                { type: "string", minLength: 1, maxLength: 200 },
                "Unique per customer. Repeat with the same body to retrieve the original receipt.",
            ),
            body: obj({ restaurant_id: uuid, total: amount, delivery_location: ref("Point") }),
        },
    );
    route(
        "get",
        "/api/orders/{id}",
        "Orders",
        "getOrder",
        "Read an authorized order",
        ref("Order"),
        { errors: [400, 404] },
    );
    route(
        "post",
        "/api/orders/{id}/status",
        "Orders",
        "changeStatus",
        "Advance or cancel an order",
        ref("Order"),
        {
            description:
                "Restaurant accepts after payment and marks READY. Assigned rider marks PICKED_UP then DELIVERED. Customer, restaurant or admin may cancel while PLACED or ACCEPTED.",
            body: obj({ status: choice(...target) }),
            errors: [400, 404, 409],
        },
    );
    route(
        "get",
        "/api/orders/{id}/track",
        "Orders",
        "trackOrder",
        "Customer · Stream delivery updates",
        ref("Tracking"),
        {
            stream: true,
            description:
                "Use curl -N with a customer bearer token. Each data field follows the Tracking schema. A fresh snapshot is sent on reconnect. Delivery or cancellation closes the stream.",
            errors: [400, 404, 503],
        },
    );
    route(
        "post",
        "/api/riders/{id}/location",
        "Dispatch",
        "ping",
        "Rider · Update location every five seconds",
        obj({ rider_id: uuid, updated: bool, seen_at: date }, ["seen_at"]),
        {
            body: ref("Point"),
            description: "Riders with no fresh ping for 60 seconds are excluded from dispatch.",
            errors: [400, 429],
        },
    );
    route(
        "get",
        "/api/riders/{id}/batches",
        "Dispatch",
        "activeBatches",
        "Rider · Active shared pickups and ordered drop-offs",
        obj({
            batches: array(
                obj({
                    batch_id: uuid,
                    distance_m: integer(),
                    pickup: ref("Point"),
                    stops: array(
                        obj({
                            order_id: uuid,
                            status: choice("READY", "PICKED_UP"),
                            ...coordinate,
                        }),
                    ),
                }),
            ),
        }),
        {
            description:
                "Returns active two-order routes in suggested delivery order. Distance in meters starts at the shared pickup. Each order keeps its own lifecycle.",
            errors: [400],
        },
    );
    route(
        "get",
        "/api/riders/{id}/offers",
        "Dispatch",
        "listOffers",
        "Rider · List unexpired offers",
        obj({ offers: array(obj(offer)) }),
        { errors: [400] },
    );
    route(
        "post",
        "/api/riders/{id}/offers/{offerId}/accept",
        "Dispatch",
        "acceptOffer",
        "Rider · Accept within 30 seconds",
        obj({ ...offer, status: choice("ASSIGNED") }),
        {
            description:
                "The rider must be online. The server checks expiry under the order lock. Order status remains READY until pickup.",
            errors: [400, 404, 409],
        },
    );
    route(
        "post",
        "/api/payments/webhook",
        "Payments",
        "paymentWebhook",
        "Record a signed payment",
        obj({ received: bool, order_id: uuid }),
        {
            public: true,
            description:
                "Sign the exact UTF-8 body, including whitespace. Timestamp tolerance is 300 seconds. Duplicate events and amount mismatches return 409.",
            header: header(
                "X-Signature",
                str,
                "t=<unix seconds>,v1=<hex HMAC-SHA256(secret, t + '.' + raw body)>",
            ),
            body: obj({
                id: { type: "string", minLength: 1, maxLength: 255 },
                type: choice("payment.succeeded"),
                data: obj({ order_id: uuid, amount }),
            }),
            errors: [400, 401, 404, 409, 413, 415, 503],
        },
    );
    route(
        "post",
        "/api/support/ask",
        "Support",
        "askSupport",
        "Customer · Ask about location or delay",
        ref("Support"),
        {
            body: {
                oneOf: [
                    obj({ order_id: uuid, question }),
                    obj({ order_id: uuid, message: question }),
                ],
            },
            errors: [400, 404, 429],
        },
    );
    route(
        "get",
        "/api/admin/summary",
        "Operations",
        "summary",
        "Admin · Count orders by status",
        obj({ orders: array(obj({ status, count: integer() })) }),
    );
    route(
        "get",
        "/api/admin/orders/{id}/delay",
        "Operations",
        "delay",
        "Admin · Inspect delay evidence",
        ref("Delay"),
        { errors: [400, 404] },
    );
    return {
        openapi: "3.0.3",
        info: {
            title: "Tomato Live",
            version: "0.1.0",
            description:
                "City delivery dispatch and live tracking. Use Authorize with a raw JWT. Monetary values are in minor units.",
        },
        servers: [{ url: "/" }],
        security: [{ bearerAuth: [] }],
        components: {
            schemas,
            securitySchemes: {
                bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
            },
        },
        paths,
    };
}

export function registerDocs(app: FastifyInstance, enabled: boolean) {
    const document = specification(enabled);
    app.register(swagger, { mode: "static", specification: { document } });
    app.register(swaggerUI, {
        routePrefix: "/docs",
        validatorUrl: false,
        theme: { title: "Tomato Live API" },
        uiConfig: { deepLinking: true, docExpansion: "list", persistAuthorization: false },
    });
    app.get("/openapi.json", () => document);
}
