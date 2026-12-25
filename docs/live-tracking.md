# Live order tracking

Set ORDER_ID and CUSTOMER_TOKEN for an order owned by the customer, then run

```bash
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Accept: text/event-stream" \
  "http://127.0.0.1:3000/api/orders/$ORDER_ID/track"
```

A missing or invalid token returns 401. Other roles receive 403. Unknown orders
and orders belonging to another customer both return 404.

## Reading events

The first SSE message contains the current order snapshot. Each subsequent
message replaces it. Read JSON from the data field of the default message
event. Use an HTTP streaming client that can supply the Authorization header.
An example message after pickup follows.

```text
data: {"type":"tracking","order_id":"<order UUID>","id":"<order UUID>","status":"PICKED_UP","total":15000,"status_history":["PLACED","ACCEPTED","READY","PICKED_UP"],"rider_id":"<rider UUID>","location":{"lat":26.199,"lng":91.69,"seen_at":"2026-12-26T10:00:00.000Z"},"eta_seconds":25}

```

While viewers are connected, each API instance checks subscribed orders in
one batched database query every 400 ms, skipping overlapping refreshes.
Rapid changes may share one snapshot. The status_history array preserves
the order of transitions. Intermediate GPS pings are not replayed.

Ignore heartbeat comments sent after approximately 15 idle seconds. Stop
reconnecting after DELIVERED or CANCELLED. Otherwise reconnect with a valid
customer token and backoff on transient failures. Each connection starts
with a fresh snapshot. JWT expiry ends the stream.

## Estimating remaining delivery time

Before pickup, sum rider-to-restaurant and restaurant-to-destination distances.
After pickup, use rider-to-destination distance. PostGIS measures each leg
in meters. Multiply by 1.25 to approximate road detours, divide by 20 km/h
converted to meters per second, round up and add 60 seconds for pickup
when READY. This estimate does not include live traffic or kitchen time.

Location and eta_seconds are null before assignment and when the latest
ping is at least 60 seconds old. Delivery sets eta_seconds to zero.
Cancellation leaves it null. Both terminal states hide the location and
close the stream.
