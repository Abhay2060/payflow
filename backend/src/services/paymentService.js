const crypto = require("crypto");
const { pool } = require("../config/db");
const { redis } = require("../config/redis");
const processorService = require("./processorService");
const { webhookQueue } = require("../utils/webhookQueue");
const { getPagination } = require("../utils/pagination");
const { getDateRange } = require("../utils/dateFilters");

const idempotencyRedisKey = (merchantId, key) =>
  `idempotency:${merchantId}:${key}`;

const canonicalize = (value) => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonicalize(value[key])])
    );
  }
  return value;
};

const getRequestFingerprint = ({ amount, currency, metadata }) =>
  JSON.stringify({
    amount,
    currency: String(currency).trim().toUpperCase(),
    metadata: canonicalize(metadata || null),
  });

const cacheIntentResponse = async (merchantId, key, response, fingerprint) => {
  await redis.setex(
    idempotencyRedisKey(merchantId, key),
    86400,
    JSON.stringify({ ...response, _requestFingerprint: fingerprint })
  );
};

const returnExistingIntent = async ({ row, merchantId, key, fingerprint }) => {
  const response = formatIntent(row);
  if (getRequestFingerprint(response) !== fingerprint) {
    const err = new Error("Idempotency key was already used with different request parameters");
    err.status = 409;
    throw err;
  }

  await cacheIntentResponse(merchantId, key, response, fingerprint);
  return { ...response, fromCache: true };
};

// ── createIntent ──────────────────────────────────────────────────────────────
const createIntent = async ({ merchantId, amount, currency, idempotencyKey: iKey, metadata }) => {
  const normalizedCurrency = currency.toUpperCase();
  const normalizedMetadata = metadata || null;
  const fingerprint = getRequestFingerprint({
    amount,
    currency: normalizedCurrency,
    metadata: normalizedMetadata,
  });

  const cached = await redis.get(idempotencyRedisKey(merchantId, iKey));
  if (cached) {
    const cachedResponse = JSON.parse(cached);
    const cachedFingerprint = cachedResponse._requestFingerprint ||
      getRequestFingerprint(cachedResponse);
    const response = { ...cachedResponse };
    delete response._requestFingerprint;

    if (cachedFingerprint !== fingerprint) {
      const err = new Error("Idempotency key was already used with different request parameters");
      err.status = 409;
      throw err;
    }

    return { ...response, fromCache: true };
  }

  // Redis is only a cache; the database unique key remains authoritative.
  // This lookup also makes replay behavior consistent after cancellation or cache expiry.
  const existing = await pool.query(
    `SELECT * FROM payment_intents WHERE merchant_id = $1 AND idempotency_key = $2`,
    [merchantId, iKey]
  );
  if (existing.rows.length > 0) {
    return returnExistingIntent({
      row: existing.rows[0], merchantId, key: iKey, fingerprint,
    });
  }

  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

  const result = await pool.query(
    `INSERT INTO payment_intents
       (merchant_id, amount, currency, status, idempotency_key, metadata, expires_at)
     VALUES ($1, $2, $3, 'created', $4, $5, $6)
     ON CONFLICT (merchant_id, idempotency_key) DO NOTHING
     RETURNING *`,
    [merchantId, amount, normalizedCurrency, iKey, normalizedMetadata ? JSON.stringify(normalizedMetadata) : null, expiresAt]
  );

  if (result.rows.length === 0) {
    const conflict = await pool.query(
      `SELECT * FROM payment_intents WHERE merchant_id = $1 AND idempotency_key = $2`,
      [merchantId, iKey]
    );
    if (conflict.rows.length === 0) {
      throw new Error("Could not resolve concurrent idempotency request");
    }
    return returnExistingIntent({
      row: conflict.rows[0], merchantId, key: iKey, fingerprint,
    });
  }

  const intent = result.rows[0];
  const response = formatIntent(intent);

  await cacheIntentResponse(merchantId, iKey, response, fingerprint);

  return response;
};

// ── confirmIntent ─────────────────────────────────────────────────────────────
const confirmIntent = async ({ intentId, merchantId, paymentMethodId }) => {
  // Atomically claim the intent so concurrent confirms cannot double-charge.
  const locked = await pool.query(
    `UPDATE payment_intents
     SET status = 'processing', updated_at = NOW()
     WHERE id = $1
       AND merchant_id = $2
       AND status = 'created'
       AND expires_at > NOW()
     RETURNING *`,
    [intentId, merchantId]
  );

  if (locked.rows.length === 0) {
    const found = await pool.query(
      `SELECT status, expires_at FROM payment_intents WHERE id = $1 AND merchant_id = $2`,
      [intentId, merchantId]
    );

    if (found.rows.length === 0) {
      const err = new Error("Payment intent not found");
      err.status = 404;
      throw err;
    }

    const current = found.rows[0];
    const stateErrors = {
      processing: "Payment is already being processed",
      succeeded:  "Payment has already succeeded",
      failed:     "Payment has already failed — create a new intent to retry",
      cancelled:  "Payment intent has been cancelled",
    };

    if (stateErrors[current.status]) {
      const err = new Error(stateErrors[current.status]);
      err.status = 409;
      throw err;
    }

    if (new Date() > new Date(current.expires_at)) {
      const err = new Error("Payment intent has expired");
      err.status = 409;
      throw err;
    }

    const err = new Error("Payment intent could not be locked for processing");
    err.status = 409;
    throw err;
  }

  const intent = locked.rows[0];

  const processorResult = await processorService.charge(
    intent.amount,
    intent.currency,
    paymentMethodId
  );

  const finalStatus = processorResult.success ? "succeeded" : "failed";

  // Create transaction record
  const txnResult = await pool.query(
    `INSERT INTO transactions
       (payment_intent_id, merchant_id, amount, currency, status,
        gateway_ref, gateway_response, failure_code, failure_message)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [
      intentId,
      merchantId,
      intent.amount,
      intent.currency,
      finalStatus,
      processorResult.success ? processorResult.gatewayRef : null,
      JSON.stringify(processorResult.raw),
      processorResult.success ? null : processorResult.failureCode,
      processorResult.success ? null : processorResult.failureMessage,
    ]
  );

  const transaction = txnResult.rows[0];

  // Update intent to final status
  const updatedIntent = await pool.query(
    `UPDATE payment_intents SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
    [finalStatus, intentId]
  );

  // Audit log — record this status change
  await pool.query(
    `INSERT INTO transaction_events
       (transaction_id, event_type, from_status, to_status, payload)
     VALUES ($1, 'status_change', 'pending', $2, $3)`,
    [
      transaction.id,
      finalStatus,
      JSON.stringify({
        gatewayRef: processorResult.success ? processorResult.gatewayRef : null,
        failureCode: processorResult.success ? null : processorResult.failureCode,
      }),
    ]
  );

  // Fetch merchant webhook URL to decide whether to enqueue
  const merchantResult = await pool.query(
    `SELECT webhook_url FROM merchants WHERE id = $1`,
    [merchantId]
  );

  const webhookUrl = merchantResult.rows[0]?.webhook_url;

  // Only enqueue if merchant has set a webhook URL
  if (webhookUrl) {
    const eventType = finalStatus === "succeeded" ? "payment.succeeded" : "payment.failed";
    const eventId = `evt_${crypto.randomUUID().replace(/-/g, "")}`;
    const createdAt = new Date().toISOString();

    await webhookQueue.add(
      "deliver",
      {
        eventId,
        createdAt,
        merchantId,
        paymentIntentId: intentId,
        eventType,
        webhookUrl,
        data: {
          id:         intentId,
          amount:     intent.amount,
          currency:   intent.currency,
          status:     finalStatus,
          gatewayRef: processorResult.success ? processorResult.gatewayRef : null,
          failureCode: processorResult.success ? null : processorResult.failureCode,
          transaction: {
            id:     transaction.id,
            status: finalStatus,
          },
        },
      },
      { jobId: eventId }
    );
  }

  return {
    intent: formatIntent(updatedIntent.rows[0]),
    transaction: formatTransaction(transaction),
  };
};

// ── cancelIntent ──────────────────────────────────────────────────────────────
const cancelIntent = async ({ intentId, merchantId }) => {
  // Atomically transition from 'created' so cancel cannot race with confirm.
  const result = await pool.query(
    `UPDATE payment_intents
     SET status = 'cancelled', updated_at = NOW()
     WHERE id = $1
       AND merchant_id = $2
       AND status = 'created'
     RETURNING *`,
    [intentId, merchantId]
  );

  if (result.rows.length === 0) {
    const found = await pool.query(
      `SELECT status FROM payment_intents WHERE id = $1 AND merchant_id = $2`,
      [intentId, merchantId]
    );

    if (found.rows.length === 0) {
      const err = new Error("Payment intent not found");
      err.status = 404;
      throw err;
    }

    const err = new Error(`Cannot cancel a payment intent with status '${found.rows[0].status}'`);
    err.status = 409;
    throw err;
  }

  const cancelledIntent = result.rows[0];
  await redis.del(idempotencyRedisKey(merchantId, cancelledIntent.idempotency_key));

  return formatIntent(cancelledIntent);
};

// ── listIntents ───────────────────────────────────────────────────────────────
const listIntents = async ({ merchantId, status, fromDate, toDate, page, limit }) => {
  const conditions = ["merchant_id = $1"];
  const values = [merchantId];
  let idx = 2;
  const dateRange = getDateRange(fromDate, toDate);

  if (status) {
    const valid = ["created", "processing", "succeeded", "failed", "cancelled"];
    if (!valid.includes(status)) {
      const err = new Error(`Invalid status. Must be one of: ${valid.join(", ")}`);
      err.status = 400;
      throw err;
    }
    conditions.push(`status = $${idx++}`);
    values.push(status);
  }

  if (dateRange.fromDate) { conditions.push(`created_at >= $${idx++}`); values.push(dateRange.fromDate); }
  if (dateRange.toDate)   { conditions.push(`created_at <= $${idx++}`); values.push(dateRange.toDate); }

  const where = conditions.join(" AND ");
  const pagination = getPagination({ page, limit });

  const countResult = await pool.query(
    `SELECT COUNT(*) FROM payment_intents WHERE ${where}`, values
  );

  const total = parseInt(countResult.rows[0].count);

  const dataResult = await pool.query(
    `SELECT * FROM payment_intents WHERE ${where} ORDER BY created_at DESC LIMIT $${idx++} OFFSET $${idx++}`,
    [...values, pagination.limit, pagination.offset]
  );

  return {
    data: dataResult.rows.map(formatIntent),
    pagination: {
      total,
      page: pagination.page,
      limit: pagination.limit,
      totalPages: Math.ceil(total / pagination.limit),
    },
  };
};

// ── getIntent ─────────────────────────────────────────────────────────────────
const getIntent = async ({ intentId, merchantId }) => {
  const intentResult = await pool.query(
    `SELECT * FROM payment_intents WHERE id = $1 AND merchant_id = $2`,
    [intentId, merchantId]
  );

  if (intentResult.rows.length === 0) {
    const err = new Error("Payment intent not found");
    err.status = 404;
    throw err;
  }

  const txnResult = await pool.query(
    `SELECT * FROM transactions WHERE payment_intent_id = $1 ORDER BY created_at ASC`,
    [intentId]
  );

  return {
    ...formatIntent(intentResult.rows[0]),
    transactions: txnResult.rows.map(formatTransaction),
  };
};

// ── Formatters ────────────────────────────────────────────────────────────────
const formatIntent = (row) => ({
  id:             row.id,
  merchantId:     row.merchant_id,
  amount:         row.amount,
  currency:       row.currency,
  status:         row.status,
  idempotencyKey: row.idempotency_key,
  metadata:       row.metadata,
  expiresAt:      row.expires_at,
  createdAt:      row.created_at,
  updatedAt:      row.updated_at,
});

const formatTransaction = (row) => ({
  id:              row.id,
  paymentIntentId: row.payment_intent_id,
  amount:          row.amount,
  currency:        row.currency,
  status:          row.status,
  gatewayRef:      row.gateway_ref,
  failureCode:     row.failure_code,
  failureMessage:  row.failure_message,
  createdAt:       row.created_at,
});

module.exports = { createIntent, confirmIntent, cancelIntent, listIntents, getIntent };
