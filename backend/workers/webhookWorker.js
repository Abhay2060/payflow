if (require.main === module) {
  require("dotenv").config();
}

const { Worker } = require("bullmq");
const axios = require("axios");
const crypto = require("crypto");
const { pool } = require("../src/config/db");
const { getConnection } = require("../src/utils/webhookQueue");

const MAX_RESPONSE_BODY_LENGTH = 4096;

// ── Helpers ───────────────────────────────────────────────────────────────────
const signPayload = (rawBody) => {
  const secret = process.env.WEBHOOK_SECRET || process.env.JWT_SECRET;
  return crypto
    .createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");
};

const formatResponseBody = (data) => {
  if (data === undefined || data === null) return null;
  const text = typeof data === "string" ? data : JSON.stringify(data);
  if (text.length <= MAX_RESPONSE_BODY_LENGTH) return text;
  return `${text.slice(0, MAX_RESPONSE_BODY_LENGTH)}\n...[truncated]`;
};

const processWebhookJob = async (job) => {
  const { merchantId, paymentIntentId, eventType, webhookUrl, data } = job.data;

  // Reuse the same event ID and timestamp across retries so payload and signature stay identical.
  const eventId = job.data.eventId || `evt_${job.id}`;
  const createdAt = job.data.createdAt || new Date(job.timestamp || Date.now()).toISOString();

  const payload = {
    id: eventId,
    event: eventType,
    createdAt,
    data,
  };

  const rawBody = JSON.stringify(payload);
  const signature = signPayload(rawBody);

  // Insert delivery record as pending before attempting
  const deliveryResult = await pool.query(
    `INSERT INTO webhook_deliveries
       (merchant_id, payment_intent_id, event_type, url, request_payload, attempt_number, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'pending')
     RETURNING id`,
    [
      merchantId,
      paymentIntentId,
      eventType,
      webhookUrl,
      rawBody,
      job.attemptsMade + 1,
    ]
  );

  const deliveryId = deliveryResult.rows[0].id;

  let responseStatus = null;
  let responseBody = null;
  let deliveryStatus = "failed";

  try {
    const response = await axios.post(webhookUrl, rawBody, {
      headers: {
        "Content-Type": "application/json",
        "X-Gateway-Signature": signature,
        "X-Gateway-Event": eventType,
        "X-Gateway-Event-Id": eventId,
        "X-Gateway-Delivery-Id": deliveryId,
        "X-Gateway-Timestamp": createdAt,
      },
      timeout: 10000,
    });

    responseStatus = response.status;
    responseBody = formatResponseBody(response.data);

    if (response.status >= 200 && response.status < 300) {
      deliveryStatus = "delivered";
    }

    console.log(`[webhook] ${eventType} (${eventId}) → ${webhookUrl} → ${response.status}`);
  } catch (err) {
    if (err.response) {
      responseStatus = err.response.status;
      responseBody = formatResponseBody(err.response.data);
      console.error(`[webhook] ${eventType} (${eventId}) → ${webhookUrl} → ${responseStatus} (failed)`);
    } else {
      responseBody = formatResponseBody(err.message);
      console.error(`[webhook] ${eventType} (${eventId}) → ${webhookUrl} → network error: ${err.message}`);
    }

    await pool.query(
      `UPDATE webhook_deliveries
       SET status = 'failed', response_status = $1, response_body = $2, updated_at = NOW()
       WHERE id = $3`,
      [responseStatus, responseBody, deliveryId]
    );

    throw err; // BullMQ will retry
  }

  await pool.query(
    `UPDATE webhook_deliveries
     SET status = $1,
         response_status = $2,
         response_body = $3,
         delivered_at = $4,
         updated_at = NOW()
     WHERE id = $5`,
    [
      deliveryStatus,
      responseStatus,
      responseBody,
      deliveryStatus === "delivered" ? new Date() : null,
      deliveryId,
    ]
  );
};

// ── Worker lifecycle ──────────────────────────────────────────────────────────
let workerInstance = null;

const startWebhookWorker = () => {
  if (workerInstance) {
    return workerInstance;
  }

  const worker = new Worker("webhooks", processWebhookJob, {
    connection: getConnection(),
    concurrency: 5,
  });

  worker.on("completed", (job) => {
    console.log(`[webhook] Job ${job.id} completed — ${job.data.eventType}`);
  });

  worker.on("failed", (job, err) => {
    console.error(`[webhook] Job ${job.id} failed (attempt ${job.attemptsMade}/${job.opts.attempts}): ${err.message}`);
  });

  worker.on("error", (err) => {
    console.error(`[webhook] Worker error: ${err.message}`);
  });

  workerInstance = worker;
  console.log("Webhook worker started — listening for jobs...");
  return workerInstance;
};

const stopWebhookWorker = async () => {
  if (!workerInstance) return;
  await workerInstance.close();
  workerInstance = null;
};

if (require.main === module) {
  startWebhookWorker();

  const shutdown = async (signal) => {
    console.log(`${signal} received. Shutting down worker...`);

    try {
      await stopWebhookWorker();
      await pool.end();

      console.log("Worker and database pool closed.");
      process.exit(0);
    } catch (error) {
      console.error("Shutdown failed:", error);
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

module.exports = { startWebhookWorker, stopWebhookWorker };