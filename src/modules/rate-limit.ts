import type { FastifyReply } from "fastify";
import { ApiError } from "./auth.js";

type Bucket = { units: number; at: number };

// One instance per route per API process. Every bucket refills in one minute.
// No await between reading and debiting a balance, including for parallel calls.
export function tokenBucket(capacity: number, now = () => performance.now(), maxKeys = 50000) {
    const buckets = new Map<string, Bucket>();
    const minute = 60000;
    return (key: string, cost = 1) => {
        if (!Number.isSafeInteger(cost) || cost < 1 || cost > capacity)
            throw new RangeError("Invalid token cost");
        const time = Math.floor(now());
        // Keep last-touch order. After one minute even an empty bucket is full.
        for (const [id, bucket] of buckets) {
            if (time - bucket.at < minute) break;
            buckets.delete(id);
        }
        const prev = buckets.get(key);
        if (!prev && buckets.size >= maxKeys) {
            const oldest = buckets.values().next().value;
            return Math.max(1, Math.ceil((minute - time + (oldest?.at ?? time)) / 1000));
        }
        // Integer units prevent floating-point rounding from adding a second to Retry-After.
        const debit = cost * minute;
        const balance = prev
            ? Math.min(capacity * minute, prev.units + (time - prev.at) * capacity)
            : capacity * minute;
        if (balance < debit) return Math.ceil((debit - balance) / (capacity * 1000));
        buckets.delete(key);
        buckets.set(key, { units: balance - debit, at: time });
        return 0;
    };
}

export function rateLimit(capacity: number) {
    const consume = tokenBucket(capacity);
    return (reply: FastifyReply, key: string, cost = 1) => {
        const seconds = consume(key, cost);
        if (!seconds) return;
        reply.header("Retry-After", String(seconds));
        reply.header("Cache-Control", "no-store");
        throw new ApiError(
            429,
            "RATE_LIMITED",
            "Too many requests. Retry after the indicated delay.",
        );
    };
}
