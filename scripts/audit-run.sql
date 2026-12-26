-- psql -v run=UUID -v expected=300. A single statement takes one consistent snapshot.
WITH batch AS (
    SELECT id,status FROM orders WHERE idem_key LIKE (:'run'::uuid::text || '-%')
), events AS (
    SELECT e.* FROM order_events e JOIN batch b ON b.id=e.order_id
), per_order AS (
    SELECT b.id,b.status,
        min(occurred_at) FILTER (WHERE kind='STATUS' AND details->>'status'='READY') AS ready,
        min(occurred_at) FILTER (WHERE kind='OFFER_CREATED') AS offered,
        min(occurred_at) FILTER (WHERE kind='RIDER_ASSIGNED') AS assigned,
        count(*) FILTER (WHERE kind='RIDER_ASSIGNED') AS assignments,
        count(*) FILTER (WHERE kind='STATUS' AND details->>'status'='DELIVERED') AS deliveries
    FROM batch b LEFT JOIN events e ON e.order_id=b.id GROUP BY b.id,b.status
), changes AS (
    SELECT id, (details->>'rider_id')::uuid AS rider, 1 AS delta
    FROM events WHERE kind='RIDER_ASSIGNED'
    UNION ALL
    SELECT id, (details->>'actor_id')::uuid, -1
    FROM events WHERE kind='STATUS' AND details->>'status'='DELIVERED'
), loads AS (
    SELECT rider,sum(delta) OVER (PARTITION BY rider ORDER BY id) AS carrying
    FROM changes
), peaks AS (
    SELECT rider,max(carrying) AS peak,min(carrying) AS low,
        (SELECT count(*) FROM rider_slots WHERE rider_id=rider) AS capacity
    FROM loads GROUP BY rider
), summary AS (
    SELECT count(*) AS orders,
        count(*) FILTER (WHERE status='DELIVERED') AS delivered,
        (SELECT count(*) FROM events WHERE kind='OFFER_CREATED' AND details ? 'surge') AS surge_offers,
        (SELECT count(DISTINCT details->>'batch_id') FROM events WHERE kind='BATCH_PLANNED') AS planned_batches,
        count(*) FILTER (WHERE assignments>1) AS double_assignments,
        count(*) FILTER (WHERE assignments<>1 OR deliveries<>1 OR ready IS NULL OR offered IS NULL) AS incomplete_histories,
        (SELECT count(*) FROM peaks WHERE peak>capacity OR peak>2 OR low<0) AS invalid_rider_loads,
        (SELECT max(peak) FROM peaks) AS peak_load,
        (SELECT count(*) FROM jobs JOIN batch ON batch.id=jobs.order_id) AS remaining_jobs,
        round((1000*percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM offered-ready)))::numeric,1) AS p95_offer_ms,
        round((1000*percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM assigned-ready)))::numeric,1) AS p95_assignment_ms
    FROM per_order
)
SELECT *, (orders=:'expected'::int AND delivered=orders AND double_assignments=0
    AND incomplete_histories=0 AND invalid_rider_loads=0 AND remaining_jobs=0 AND orders>0) AS audit_pass
FROM summary;
