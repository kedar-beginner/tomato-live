import { z } from "zod";

const tools = {
    get_order_tracking: "Look up delivery status, rider location and ETA.",
    explain_order_delay:
        "Check why an order is late or stalled using dispatch and payment evidence.",
};
export type ToolName = keyof typeof tools;

// Small multinomial naive Bayes router. Equal priors, add-one smoothing.
const examples: Record<ToolName, string[]> = {
    get_order_tracking: [
        "where is my order",
        "track my food",
        "where is the rider",
        "what is my order status",
        "when will my delivery arrive",
        "eta arrival time",
        "show location of courier",
        "has my order arrived",
        "where is it now",
    ],
    explain_order_delay: [
        "why is my order late",
        "why is it late",
        "why the delay",
        "what caused the delay",
        "why is my order delayed",
        "why is delivery taking so long",
        "still waiting for food",
        "rider stuck or offline",
        "what is holding it up",
        "why hasn't it arrived yet",
        "running behind schedule",
    ],
};
const tokenize = (text: string) => text.toLowerCase().match(/[a-z]+/g) ?? [];
const names = Object.keys(tools) as ToolName[];
const vocab = new Set<string>();
const classes = names.map((name) => {
    const words = examples[name].flatMap(tokenize);
    const counts = new Map<string, number>();
    for (const word of words) {
        vocab.add(word);
        counts.set(word, (counts.get(word) ?? 0) + 1);
    }
    return { name, counts, size: words.length };
});

function local(question: string): ToolName {
    const words = tokenize(question).filter((w) => vocab.has(w));
    let best = -Infinity;
    let selected: ToolName = "get_order_tracking";
    for (const group of classes) {
        const score = words.reduce(
            (sum, w) =>
                sum + Math.log(((group.counts.get(w) ?? 0) + 1) / (group.size + vocab.size)),
            0,
        );
        if (score > best) {
            best = score;
            selected = group.name;
        }
    }
    return selected;
}

const call = z.object({
    choices: z
        .array(
            z.object({
                message: z.object({
                    tool_calls: z.tuple([
                        z.object({
                            type: z.literal("function"),
                            function: z.object({
                                name: z.enum(["get_order_tracking", "explain_order_delay"]),
                                arguments: z.string(),
                            }),
                        }),
                    ]),
                }),
            }),
        )
        .nonempty(),
});

// Optional Chat Completions compatible router. No model-supplied identifiers or text are trusted.
export async function chooseTool(
    question: string,
    env: NodeJS.ProcessEnv = process.env,
    send: typeof fetch = fetch,
) {
    const { SUPPORT_AI_URL: url, SUPPORT_AI_KEY: key, SUPPORT_AI_MODEL: model } = env;
    if (url && key && model) {
        try {
            if (new URL(url).protocol !== "https:") throw new Error("HTTPS required");
            const res = await send(url, {
                method: "POST",
                redirect: "error",
                signal: AbortSignal.timeout(2000),
                headers: { "content-type": "application/json", authorization: "Bearer " + key },
                body: JSON.stringify({
                    model,
                    messages: [
                        {
                            role: "system",
                            content:
                                "Choose one tool for this customer question. Never supply an order ID.",
                        },
                        { role: "user", content: question },
                    ],
                    tools: names.map((name) => ({
                        type: "function",
                        function: {
                            name,
                            description: tools[name],
                            parameters: {
                                type: "object",
                                properties: {},
                                additionalProperties: false,
                            },
                        },
                    })),
                    tool_choice: "required",
                }),
            });
            if (res.ok) {
                const fn = call.parse(await res.json()).choices[0]?.message.tool_calls[0].function;
                if (fn && z.strictObject({}).safeParse(JSON.parse(fn.arguments)).success)
                    return { name: fn.name, router: "provider" };
            }
        } catch {
            // Invalid output, network errors and timeouts all use the local classifier.
        }
    }
    return { name: local(question), router: "local" };
}
