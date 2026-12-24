import { z } from "zod";

const schema = z.object({
    HOST: z.ipv4().default("127.0.0.1"),

    PORT: z
        .string()
        .regex(/^[0-9]+$/)
        .default("3000")
        .transform(Number)
        .pipe(z.int().min(1).max(65535)),

    ENABLE_EVAL: z
        .enum(["true", "false"])
        .default("false")
        .transform((value) => value === "true"),
});

export function parseEnv(env: NodeJS.ProcessEnv) {
    const result = schema.safeParse(env);

    if (!result.success) {
        const fields = result.error.issues.map((issue) => issue.path.join("."));

        throw new Error("Invalid environment variables: " + fields.join(", "));
    }

    return result.data;
}
