# Order support

Use the customer token that owns the order. Set ORDER_ID and CUSTOMER_TOKEN
in your shell and run

```bash
curl -sS http://127.0.0.1:3000/api/support/ask \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"order_id\":\"$ORDER_ID\",\"question\":\"Why is it late?\"}"
```

The body accepts a UUID order_id and one question of 1–500 characters.
The message field is an alias for question. Try "Where is my order?" for
tracking. Both tools return answer, order_id, status, location, eta_seconds,
router and tool_calls. Delay answers include delay_reason.

## How an answer is built

The default local classifier uses multinomial naive Bayes trained at startup
on short English examples for two intents. It always picks one of the two
tools. It is designed for order questions and may misclassify unfamiliar
phrasing or unrelated requests.

1. Authenticate the customer and verify the order belongs to them.
2. Choose get_order_tracking or explain_order_delay.
3. Bind the order and customer IDs on the server. The selected tool reads
   a consistent PostgreSQL snapshot and checks ownership again.
4. Render the response from recorded facts using the same ETA as live tracking.
   No generated prose or user-supplied status becomes an order fact.

Optional external routing uses a Chat Completions compatible function-calling
endpoint. Set SUPPORT_AI_URL to the full HTTPS endpoint, SUPPORT_AI_MODEL to a
tool-capable model ID and SUPPORT_AI_KEY to its credential in the API process.
Keep credentials out of git. Leaving any value unset selects local routing.
When enabled, the provider receives the question text, which may contain
personal information, plus tool descriptions and routing instructions.
The server does not attach tokens from customers, database rows or GPS data.
Only one allowlisted call with empty arguments is accepted. Provider failures,
invalid calls and timeouts after two seconds fall back to the local classifier.

## Operations

```bash
curl -sS "http://127.0.0.1:3000/api/admin/orders/$ORDER_ID/delay" \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

This admin-only view returns the current classification, ETA, payment flag,
expired offer count, pending offer flag and current queue attempt count.
The attempt count defaults to zero when the queue job has been removed.

A pending stage describes what is outstanding. The schema has no promised
delivery deadline, so the service cannot independently establish lateness.
It reports UNKNOWN for an in-transit order without evidence of a specific
problem. RIDER_LOCATION_STALE means live tracking is unavailable. It does
not establish why a delivery was delayed. Terminal orders return NONE.
