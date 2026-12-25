import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

const claims = z.object({
    sub: z.uuid(),
    role: z.enum(["customer", "restaurant", "rider", "admin"]),
    exp: z.number().int().positive(),
});

export type Actor = z.infer<typeof claims>;
export type Role = Actor["role"];

export class ApiError extends Error {
    readonly statusCode: number;
    readonly code: string;

    constructor(statusCode: number, code: string, message: string) {
        super(message);
        this.statusCode = statusCode;
        this.code = code;
    }
}

export function registerErrors(app: FastifyInstance) {
    app.setNotFoundHandler(() => {
        throw new ApiError(404, "NOT_FOUND", "Route not found");
    });

    app.setErrorHandler((error, request, reply) => {
        const status =
            error instanceof ApiError
                ? error.statusCode
                : error instanceof Error &&
                    "statusCode" in error &&
                    typeof error.statusCode === "number" &&
                    error.statusCode >= 400 &&
                    error.statusCode < 500
                  ? error.statusCode
                  : 500;
        if (status >= 500) request.log.error({ err: error }, "API request failed");
        const code =
            error instanceof ApiError
                ? error.code
                : status === 500
                  ? "INTERNAL_ERROR"
                  : "INVALID_REQUEST";
        const message =
            error instanceof ApiError
                ? error.message
                : status === 500
                  ? "Internal server error"
                  : "Invalid request";
        return reply.code(status).send({ error: { code, message, request_id: request.id } });
    });
}

export async function requireActor(request: FastifyRequest, role?: Role, ownerId?: string) {
    let actor: Actor;
    try {
        actor = claims.parse(await request.jwtVerify());
    } catch {
        throw new ApiError(401, "UNAUTHORIZED", "A valid bearer token is required");
    }
    if (
        (role !== undefined && role !== actor.role) ||
        (ownerId !== undefined && actor.sub !== ownerId)
    ) {
        throw new ApiError(403, "FORBIDDEN", "Access denied");
    }
    return actor;
}
