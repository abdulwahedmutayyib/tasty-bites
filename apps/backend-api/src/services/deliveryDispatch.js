'use strict';

class DispatchTimeoutError extends Error {
  constructor(provider, timeoutMs) { super(`${provider} dispatch timed out after ${timeoutMs} ms.`); this.name = 'DispatchTimeoutError'; }
}

function normalizeStatus(status) { return String(status || 'REQUESTED').toUpperCase().replace(/[ -]+/g, '_'); }

async function saveAttemptStatus(client, id, status, errorMessage = null, externalDeliveryId = null) {
  await client.query(`UPDATE delivery_attempts SET status=$1,error_message=$2,
    external_delivery_id=COALESCE($3,external_delivery_id),updated_at=now() WHERE id=$4`, [status, errorMessage, externalDeliveryId, id]);
}

async function cancelExternal(provider, externalDeliveryId, deliveryProvider) {
  if (!externalDeliveryId) return;
  try { await deliveryProvider.cancelDispatch(provider, externalDeliveryId); } catch { /* best effort; the attempt remains visible for manual follow-up */ }
}

async function assignAttempt(pool, { orderId, attemptId, provider, externalDeliveryId, dispatch, deliveryProvider }) {
  const client = await pool.connect();
  let didCancel = false, output;
  try {
    await client.query('BEGIN');
    const result = await client.query(`UPDATE orders SET delivery_provider=$1,external_delivery_id=$2,
      delivery_status='ASSIGNED',attention_required=FALSE,updated_at=now()
      WHERE id=$3 AND delivery_provider IS NULL AND status IN ('READY_FOR_PICKUP','OUT_FOR_DELIVERY') RETURNING id`, [provider, externalDeliveryId, orderId]);
    if (!result.rowCount) {
      const current = await client.query('SELECT delivery_provider,external_delivery_id FROM orders WHERE id=$1', [orderId]);
      if (current.rows[0]?.delivery_provider === provider && current.rows[0]?.external_delivery_id === externalDeliveryId) {
        await client.query("UPDATE delivery_attempts SET status='ASSIGNED',updated_at=now() WHERE id=$1", [attemptId]);
        output = { assigned: true, duplicate: true };
      } else {
        await client.query("UPDATE delivery_attempts SET status='CANCELLED',error_message='Another provider was assigned first.',updated_at=now() WHERE id=$1", [attemptId]);
        didCancel = true; output = { assigned: false, cancelled: true };
      }
      await client.query('COMMIT');
    } else {
      await client.query("UPDATE delivery_attempts SET status='ASSIGNED',error_message=NULL,updated_at=now() WHERE id=$1", [attemptId]);
      await client.query(`INSERT INTO deliveries(order_id,provider,external_booking_id,rider_name,rider_phone,tracking_url,status,attention_required)
        VALUES($1,$2,$3,$4,$5,$6,'ASSIGNED',FALSE)
        ON CONFLICT(order_id) DO UPDATE SET provider=EXCLUDED.provider,external_booking_id=EXCLUDED.external_booking_id,
          rider_name=EXCLUDED.rider_name,rider_phone=EXCLUDED.rider_phone,tracking_url=EXCLUDED.tracking_url,status='ASSIGNED',attention_required=FALSE,updated_at=now()`,
      [orderId, provider, externalDeliveryId, dispatch.riderName || null, dispatch.riderPhone || null, dispatch.trackingUrl || null]);
      await client.query('COMMIT'); output = { assigned: true };
    }
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { client.release(); }
  if (didCancel) await cancelExternal(provider, externalDeliveryId, deliveryProvider);
  return output;
}

function timeoutDispatch(promise, timeoutMs, provider, onLateResult) {
  let timedOut = false;
  const controller = new AbortController();
  const guarded = Promise.resolve().then(() => promise(controller.signal)).then(async (result) => {
    if (timedOut) await onLateResult(result);
    return result;
  });
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => { timedOut = true; controller.abort(); reject(new DispatchTimeoutError(provider, timeoutMs)); }, timeoutMs); });
  return Promise.race([guarded, timeout]).finally(() => clearTimeout(timer));
}

async function dispatchOrder(pool, { orderId, deliveryProvider, providerOrder = deliveryProvider.providers, timeoutMs = 60000 }) {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [`tasty-bites-delivery:${orderId}`]);
    const found = await client.query(`SELECT o.id,o.delivery_mode,o.distance_km,o.delivery_provider,o.external_delivery_id,
      b.lat AS branch_lat,b.lng AS branch_lng,b.address AS branch_address,o.customer_lat,o.customer_lng,o.customer_address
      FROM orders o LEFT JOIN branches b ON b.id=o.branch_id WHERE o.id=$1`, [orderId]);
    if (!found.rowCount) return { missing: true };
    const order = found.rows[0];
    if (order.delivery_mode !== 'RAPIDO' || Number(order.distance_km) <= 2) {
      if (order.delivery_provider == null) await client.query(`UPDATE orders SET delivery_provider='SELF',external_delivery_id=NULL,
        delivery_status='SELF',attention_required=FALSE,updated_at=now() WHERE id=$1 AND delivery_provider IS NULL`, [orderId]);
      return { selfDelivery: true, provider: 'SELF' };
    }
    if (order.delivery_provider) return { assigned: true, provider: order.delivery_provider, externalDeliveryId: order.external_delivery_id };

    const prior = await client.query('SELECT provider,status FROM delivery_attempts WHERE order_id=$1 ORDER BY created_at DESC', [orderId]);
    const latestAttempt = new Map();
    for (const attempt of prior.rows) if (!latestAttempt.has(attempt.provider)) latestAttempt.set(attempt.provider, attempt.status);
    for (const provider of providerOrder) {
      const priorStatus = latestAttempt.get(provider);
      if (priorStatus === 'REQUESTED') return { requested: true, provider };
      if (priorStatus === 'ASSIGNED') return { assigned: true, provider };
    }

    const input = {
      pickup: { lat: Number(order.branch_lat), lng: Number(order.branch_lng), address: order.branch_address },
      drop: { lat: Number(order.customer_lat), lng: Number(order.customer_lng), address: order.customer_address },
      idempotencyKey: `tasty-bites-order-${order.id}`
    };
    for (const provider of providerOrder) {
      if (['NO_DRIVER','FAILED','TIMEOUT','CANCELLED'].includes(latestAttempt.get(provider))) continue;
      const inserted = await client.query("INSERT INTO delivery_attempts(order_id,provider,status) VALUES($1,$2,'REQUESTED') RETURNING id", [orderId, provider]);
      const attemptId = inserted.rows[0].id;
      let dispatch;
      try {
        dispatch = await timeoutDispatch(async (signal) => {
          if (typeof deliveryProvider.requestQuote === 'function') await deliveryProvider.requestQuote(provider, { ...input, signal });
          if (signal.aborted) throw new DispatchTimeoutError(provider, timeoutMs);
          return deliveryProvider.createDispatch(provider, { ...input, signal });
        }, timeoutMs, provider, async (lateResult) => {
          await cancelExternal(provider, lateResult?.externalDeliveryId || lateResult?.externalBookingId, deliveryProvider);
        });
      } catch (error) {
        const timeout = error instanceof DispatchTimeoutError;
        await saveAttemptStatus(client, attemptId, timeout ? 'TIMEOUT' : 'FAILED', error.message);
        if (!timeout) continue;
        // A provider may finish after our deadline. timeoutDispatch cancels any late result.
        continue;
      }
      const externalDeliveryId = dispatch.externalDeliveryId || dispatch.externalBookingId || null;
      const status = normalizeStatus(dispatch.status);
      if (status === 'NO_DRIVER') {
        await saveAttemptStatus(client, attemptId, 'NO_DRIVER', dispatch.errorMessage || null, externalDeliveryId);
        await cancelExternal(provider, externalDeliveryId, deliveryProvider);
        continue;
      }
      if (status === 'FAILED' || status === 'CANCELLED') {
        await saveAttemptStatus(client, attemptId, status, dispatch.errorMessage || null, externalDeliveryId);
        await cancelExternal(provider, externalDeliveryId, deliveryProvider);
        continue;
      }
      if (status === 'ASSIGNED' && externalDeliveryId) {
        const assigned = await assignAttempt(pool, { orderId, attemptId, provider, externalDeliveryId, dispatch, deliveryProvider });
        if (assigned.assigned) return { assigned: true, provider, externalDeliveryId };
        return { assigned: false, cancelled: true };
      }
      await saveAttemptStatus(client, attemptId, 'REQUESTED', null, externalDeliveryId);
      await client.query(`UPDATE orders SET delivery_status='REQUESTED',updated_at=now()
        WHERE id=$1 AND delivery_provider IS NULL`, [orderId]);
      return { requested: true, provider, externalDeliveryId };
    }
    await client.query(`UPDATE orders SET attention_required=TRUE,delivery_status='FAILED',updated_at=now()
      WHERE id=$1 AND delivery_provider IS NULL`, [orderId]);
    return { failed: true, attentionRequired: true };
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', [`tasty-bites-delivery:${orderId}`]).catch(() => {});
    client.release();
  }
}

async function applyProviderWebhook(pool, { provider, externalDeliveryId, status, eventId, deliveryProvider, timeoutMs = 60000 }) {
  const normalized = normalizeStatus(status);
  const client = await pool.connect();
  let cancelLoser = null, nextOrderStatus;
  try {
    await client.query('BEGIN');
    const found = await client.query(`SELECT a.id AS attempt_id,a.order_id,a.status AS attempt_status,o.status AS order_status,
      o.delivery_provider,o.external_delivery_id,o.delivery_mode,o.distance_km
      FROM delivery_attempts a JOIN orders o ON o.id=a.order_id
      WHERE a.provider=$1 AND a.external_delivery_id=$2 FOR UPDATE OF a,o`, [provider, externalDeliveryId]);
    if (!found.rowCount) { await client.query('ROLLBACK'); return { missing: true }; }
    const row = found.rows[0];
    nextOrderStatus = row.order_status;
    if (row.delivery_mode !== 'RAPIDO' || Number(row.distance_km) <= 2) { await client.query('ROLLBACK'); return { ignored: true, selfDelivery: true }; }
    const scopedEventId = eventId ? `${provider}:${eventId}` : `${provider}:${externalDeliveryId}:${normalized}`;
    const inserted = await client.query(`INSERT INTO delivery_webhook_events(event_id,provider,external_booking_id,status)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING event_id`, [scopedEventId, provider, externalDeliveryId, normalized]);
    if (!inserted.rowCount) { await client.query('COMMIT'); return { duplicate: true, status: row.order_status }; }

    if (['ASSIGNED','ACCEPTED','BOOKED','RIDER_ASSIGNED','ARRIVED','ARRIVED_AT_PICKUP'].includes(normalized)) {
      const won = await client.query(`UPDATE orders SET delivery_provider=$1,external_delivery_id=$2,delivery_status='ASSIGNED',
        attention_required=FALSE,updated_at=now() WHERE id=$3 AND delivery_provider IS NULL
        AND status IN ('READY_FOR_PICKUP','OUT_FOR_DELIVERY') RETURNING id`, [provider, externalDeliveryId, row.order_id]);
      if (won.rowCount) {
        await client.query("UPDATE delivery_attempts SET status='ASSIGNED',error_message=NULL,updated_at=now() WHERE id=$1", [row.attempt_id]);
        await client.query(`INSERT INTO deliveries(order_id,provider,external_booking_id,status,attention_required)
          VALUES($1,$2,$3,'ASSIGNED',FALSE) ON CONFLICT(order_id) DO UPDATE SET provider=EXCLUDED.provider,
          external_booking_id=EXCLUDED.external_booking_id,status='ASSIGNED',attention_required=FALSE,updated_at=now()`, [row.order_id, provider, externalDeliveryId]);
      } else if (row.delivery_provider === provider && row.external_delivery_id === externalDeliveryId) {
        await client.query("UPDATE delivery_attempts SET status='ASSIGNED',updated_at=now() WHERE id=$1", [row.attempt_id]);
      } else {
        await client.query("UPDATE delivery_attempts SET status='CANCELLED',error_message='Another provider was assigned first.',updated_at=now() WHERE id=$1", [row.attempt_id]);
        cancelLoser = { provider, externalDeliveryId };
      }
    } else if (['NO_DRIVER','FAILED','TIMEOUT','CANCELLED','CANCELED'].includes(normalized)) {
      const attemptStatus = normalized === 'CANCELED' ? 'CANCELLED' : normalized;
      await client.query('UPDATE delivery_attempts SET status=$1,updated_at=now() WHERE id=$2', [attemptStatus, row.attempt_id]);
      if (row.delivery_provider === provider && row.external_delivery_id === externalDeliveryId) {
        await client.query("UPDATE orders SET attention_required=TRUE,delivery_status=$1,updated_at=now() WHERE id=$2", [attemptStatus, row.order_id]);
        await client.query('UPDATE deliveries SET status=$1,attention_required=TRUE,updated_at=now() WHERE order_id=$2', [attemptStatus, row.order_id]);
      }
    } else {
      const next = { PICKED_UP: ['PICKED_UP','OUT_FOR_DELIVERY'], RIDER_PICKED_UP: ['PICKED_UP','OUT_FOR_DELIVERY'], IN_TRANSIT: ['PICKED_UP','OUT_FOR_DELIVERY'], STARTED: ['PICKED_UP','OUT_FOR_DELIVERY'], OUT_FOR_DELIVERY: ['PICKED_UP','OUT_FOR_DELIVERY'], COMPLETED: ['DELIVERED','DELIVERED'], DELIVERED: ['DELIVERED','DELIVERED'] }[normalized];
      if (next && row.delivery_provider === provider && row.external_delivery_id === externalDeliveryId) {
        await client.query('UPDATE orders SET delivery_status=$1,status=$2,attention_required=FALSE,delivered_at=CASE WHEN $2=\'DELIVERED\' THEN COALESCE(delivered_at,now()) ELSE delivered_at END,updated_at=now() WHERE id=$3', [next[0], next[1], row.order_id]);
        await client.query('UPDATE deliveries SET status=$1,attention_required=FALSE,updated_at=now() WHERE order_id=$2', [next[0], row.order_id]);
        nextOrderStatus = next[1];
      }
    }
    await client.query('COMMIT');
    if (cancelLoser) await cancelExternal(cancelLoser.provider, cancelLoser.externalDeliveryId, deliveryProvider);
    let fallback = null;
    if (!cancelLoser && row.delivery_provider == null && ['NO_DRIVER','FAILED','TIMEOUT'].includes(normalized)) {
      fallback = await dispatchOrder(pool, { orderId: row.order_id, deliveryProvider, providerOrder: deliveryProvider.providers, timeoutMs });
    }
    return { orderId: row.order_id, status: nextOrderStatus, cancelled: Boolean(cancelLoser), fallback };
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { client.release(); }
}

module.exports = { dispatchOrder, applyProviderWebhook, assignAttempt, normalizeStatus, DispatchTimeoutError };
