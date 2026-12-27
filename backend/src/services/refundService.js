const { pool } = require("../config/db");
const processorService = require("./processorService");

const resolveExistingRefund = ({ existing, transactionId, amount, reason }) => {
  if (
    existing.transaction_id !== transactionId ||
    existing.amount !== amount ||
    existing.reason !== reason
  ) {
    const err = new Error("Idempotency key was already used with different refund parameters");
    err.status = 409;
    throw err;
  }

  return { ...formatRefund(existing), fromIdempotency: true };
};

// ── createRefund ──────────────────────────────────────────────────────────────
const createRefund = async ({ transactionId, merchantId, amount, reason, idempotencyKey = null }) => {
  if (idempotencyKey) {
    const existingResult = await pool.query(
      `SELECT * FROM refunds WHERE merchant_id = $1 AND idempotency_key = $2`,
      [merchantId, idempotencyKey]
    );
    if (existingResult.rows.length > 0) {
      return resolveExistingRefund({
        existing: existingResult.rows[0],
        transactionId,
        amount,
        reason,
      });
    }
  }

  let transaction;
  let refund;
  let idempotencyConflict = false;
  const reservationClient = await pool.connect();

  try {
    await reservationClient.query("BEGIN");

    // Lock the transaction so simultaneous refunds cannot spend the same balance.
    const txnResult = await reservationClient.query(
      `SELECT * FROM transactions WHERE id = $1 AND merchant_id = $2 FOR UPDATE`,
      [transactionId, merchantId]
    );

    if (txnResult.rows.length === 0) {
      const err = new Error("Transaction not found");
      err.status = 404;
      throw err;
    }

    transaction = txnResult.rows[0];

    if (transaction.status !== "succeeded") {
      const err = new Error(`Cannot refund a transaction with status '${transaction.status}'`);
      err.status = 409;
      throw err;
    }

    // Pending refunds reserve balance until the processor marks them succeeded or failed.
    const refundedResult = await reservationClient.query(
      `SELECT COALESCE(SUM(amount), 0) AS total_refunded
       FROM refunds
       WHERE transaction_id = $1 AND status IN ('pending', 'succeeded')`,
      [transactionId]
    );

    const alreadyRefunded = parseInt(refundedResult.rows[0].total_refunded, 10);
    const available = transaction.amount - alreadyRefunded;

    if (amount > available) {
      const err = new Error(
        `Refund amount ${amount} exceeds available balance ${available}`
      );
      err.status = 422;
      throw err;
    }

    const refundResult = idempotencyKey
      ? await reservationClient.query(
          `INSERT INTO refunds (transaction_id, merchant_id, amount, reason, idempotency_key, status)
           VALUES ($1, $2, $3, $4, $5, 'pending')
           ON CONFLICT (merchant_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
           RETURNING *`,
          [transactionId, merchantId, amount, reason, idempotencyKey]
        )
      : await reservationClient.query(
          `INSERT INTO refunds (transaction_id, merchant_id, amount, reason, status)
           VALUES ($1, $2, $3, $4, 'pending')
           RETURNING *`,
          [transactionId, merchantId, amount, reason]
        );

    if (refundResult.rows.length === 0) {
      idempotencyConflict = true;
      await reservationClient.query("ROLLBACK");
    } else {
      refund = refundResult.rows[0];

      await reservationClient.query(
        `INSERT INTO transaction_events
           (transaction_id, event_type, from_status, to_status, payload)
         VALUES ($1, 'refund_initiated', NULL, 'pending', $2)`,
        [transactionId, JSON.stringify({ refundId: refund.id, amount, reason })]
      );

      await reservationClient.query("COMMIT");
    }
  } catch (error) {
    await reservationClient.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    reservationClient.release();
  }

  if (idempotencyConflict) {
    const conflictResult = await pool.query(
      `SELECT * FROM refunds WHERE merchant_id = $1 AND idempotency_key = $2`,
      [merchantId, idempotencyKey]
    );
    if (conflictResult.rows.length === 0) {
      throw new Error("Could not resolve concurrent refund idempotency request");
    }
    return resolveExistingRefund({
      existing: conflictResult.rows[0],
      transactionId,
      amount,
      reason,
    });
  }

  // The committed pending row reserves this amount while the processor runs.
  // With a real processor, network timeouts have an unknown outcome and should
  // remain pending until reconciled against the processor status API.
  let processorResult;
  try {
    processorResult = await processorService.refund(
      amount,
      transaction.currency,
      transaction.gateway_ref
    );
  } catch (err) {
    processorResult = {
      success: false,
      failureCode: "processor_error",
      failureMessage: err.message || "Refund processor failed unexpectedly",
      raw: {
        processor: "mock",
        status: "error",
        error: err.message || "Unknown processor error",
        timestamp: new Date().toISOString(),
      },
    };
  }

  const finalStatus = processorResult.success ? "succeeded" : "failed";
  const finalizeClient = await pool.connect();
  let updatedRefund;

  try {
    await finalizeClient.query("BEGIN");
    // Only transition from 'pending' so finalization cannot clash with stale recovery.
    const updateResult = await finalizeClient.query(
      `UPDATE refunds
       SET status           = $1,
           gateway_ref      = $2,
           gateway_response = $3,
           failure_code     = $4,
           failure_message  = $5,
           updated_at       = NOW()
       WHERE id = $6 AND status = 'pending'
       RETURNING *`,
      [
        finalStatus,
        processorResult.success ? processorResult.gatewayRef : null,
        JSON.stringify(processorResult.raw),
        processorResult.success ? null : processorResult.failureCode,
        processorResult.success ? null : processorResult.failureMessage,
        refund.id,
      ]
    );

    if (updateResult.rows.length === 0) {
      const currentResult = await finalizeClient.query(
        `SELECT * FROM refunds WHERE id = $1`,
        [refund.id]
      );
      updatedRefund = currentResult.rows[0];
    } else {
      updatedRefund = updateResult.rows[0];

      await finalizeClient.query(
        `INSERT INTO transaction_events
           (transaction_id, event_type, from_status, to_status, payload)
         VALUES ($1, 'refund_completed', 'pending', $2, $3)`,
        [
          transactionId,
          finalStatus,
          JSON.stringify({
            refundId: refund.id,
            amount,
            gatewayRef: processorResult.success ? processorResult.gatewayRef : null,
            failureCode: processorResult.success ? null : processorResult.failureCode,
          }),
        ]
      );
    }

    await finalizeClient.query("COMMIT");
  } catch (error) {
    await finalizeClient.query("ROLLBACK").catch(() => {});
    console.error(`[refund] Failed to finalize refund ${refund.id}:`, error.message);
    throw error;
  } finally {
    finalizeClient.release();
  }

  return formatRefund(updatedRefund);
};

// ── reconcileStalePendingRefunds ──────────────────────────────────────────────
// Recovers refunds left in 'pending' after a crash or failed finalization.
// With a real processor, query its refund status API before marking failed.
const reconcileStalePendingRefunds = async ({ staleAfterMinutes = 15 } = {}) => {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const recovered = await client.query(
      `WITH stale AS (
         SELECT id, transaction_id, amount
         FROM refunds
         WHERE status = 'pending'
           AND updated_at < NOW() - ($1::int * INTERVAL '1 minute')
         FOR UPDATE SKIP LOCKED
       )
       UPDATE refunds r
       SET status          = 'failed',
           failure_code    = 'stale_pending_recovered',
           failure_message = 'Refund stayed pending past timeout and was recovered',
           updated_at      = NOW()
       FROM stale
       WHERE r.id = stale.id
       RETURNING r.id, r.transaction_id, r.amount`,
      [staleAfterMinutes]
    );

    for (const row of recovered.rows) {
      await client.query(
        `INSERT INTO transaction_events
           (transaction_id, event_type, from_status, to_status, payload)
         VALUES ($1, 'refund_completed', 'pending', 'failed', $2)`,
        [
          row.transaction_id,
          JSON.stringify({
            refundId: row.id,
            amount: row.amount,
            failureCode: "stale_pending_recovered",
            recovered: true,
          }),
        ]
      );
    }

    await client.query("COMMIT");
    return recovered.rows.length;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
};

// ── listRefunds ───────────────────────────────────────────────────────────────
const listRefunds = async ({ transactionId, merchantId }) => {
  // Verify the transaction belongs to this merchant first
  const txnCheck = await pool.query(
    `SELECT id FROM transactions WHERE id = $1 AND merchant_id = $2`,
    [transactionId, merchantId]
  );

  if (txnCheck.rows.length === 0) {
    const err = new Error("Transaction not found");
    err.status = 404;
    throw err;
  }

  const result = await pool.query(
    `SELECT * FROM refunds WHERE transaction_id = $1 ORDER BY created_at ASC`,
    [transactionId]
  );

  return result.rows.map(formatRefund);
};

// ── getTransactionWithEvents ──────────────────────────────────────────────────
const getTransactionWithEvents = async ({ transactionId, merchantId }) => {
  // Verify ownership
  const txnResult = await pool.query(
    `SELECT * FROM transactions WHERE id = $1 AND merchant_id = $2`,
    [transactionId, merchantId]
  );

  if (txnResult.rows.length === 0) {
    const err = new Error("Transaction not found");
    err.status = 404;
    throw err;
  }

  const transaction = txnResult.rows[0];

  // Fetch all refunds
  const refundsResult = await pool.query(
    `SELECT * FROM refunds WHERE transaction_id = $1 ORDER BY created_at ASC`,
    [transactionId]
  );

  // Fetch all events — sorted ASC so you see the full timeline
  const eventsResult = await pool.query(
    `SELECT * FROM transaction_events WHERE transaction_id = $1 ORDER BY created_at ASC`,
    [transactionId]
  );

  return {
    ...formatTransaction(transaction),
    refunds: refundsResult.rows.map(formatRefund),
    events: eventsResult.rows.map(formatEvent),
  };
};

// ── getEvents ─────────────────────────────────────────────────────────────────
const getEvents = async ({ transactionId, merchantId }) => {
  const txnCheck = await pool.query(
    `SELECT id FROM transactions WHERE id = $1 AND merchant_id = $2`,
    [transactionId, merchantId]
  );

  if (txnCheck.rows.length === 0) {
    const err = new Error("Transaction not found");
    err.status = 404;
    throw err;
  }

  const result = await pool.query(
    `SELECT * FROM transaction_events WHERE transaction_id = $1 ORDER BY created_at ASC`,
    [transactionId]
  );

  return result.rows.map(formatEvent);
};

// ── Formatters ────────────────────────────────────────────────────────────────
const formatTransaction = (row) => ({
  id:              row.id,
  paymentIntentId: row.payment_intent_id,
  merchantId:      row.merchant_id,
  amount:          row.amount,
  currency:        row.currency,
  status:          row.status,
  gatewayRef:      row.gateway_ref,
  failureCode:     row.failure_code,
  failureMessage:  row.failure_message,
  createdAt:       row.created_at,
  updatedAt:       row.updated_at,
});

const formatRefund = (row) => ({
  id:             row.id,
  transactionId:  row.transaction_id,
  merchantId:     row.merchant_id,
  amount:         row.amount,
  reason:         row.reason,
  idempotencyKey: row.idempotency_key ?? null,
  status:         row.status,
  gatewayRef:     row.gateway_ref,
  failureCode:    row.failure_code,
  failureMessage: row.failure_message,
  createdAt:      row.created_at,
  updatedAt:      row.updated_at,
});

const formatEvent = (row) => ({
  id:            row.id,
  transactionId: row.transaction_id,
  eventType:     row.event_type,
  fromStatus:    row.from_status,
  toStatus:      row.to_status,
  payload:       row.payload,
  createdAt:     row.created_at,
});

module.exports = {
  createRefund,
  reconcileStalePendingRefunds,
  listRefunds,
  getTransactionWithEvents,
  getEvents,
};
