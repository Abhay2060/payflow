require("dotenv").config();

const express = require("express");
const { pool, connectDB } = require("./src/config/db");
const { redis, connectRedis } = require("./src/config/redis");
const { webhookQueue } = require("./src/utils/webhookQueue");
const { startWebhookWorker, stopWebhookWorker } = require("./workers/webhookWorker");
const errorHandler = require("./src/middleware/errorHandler");
const cors = require("cors");

const authRoutes         = require("./src/routes/auth");
const merchantRoutes     = require("./src/routes/merchants");
const paymentIntentRoutes = require("./src/routes/paymentIntents");
const transactionRoutes   = require("./src/routes/transactions");
const webhookRoutes       = require("./src/routes/webhooks");

const app = express();

app.use(cors({origin: process.env.CORS_ORIGIN , credentials: true})); // Adjust CORS settings as needed
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok", timestamp: new Date().toISOString() });
});

app.use("/auth",            authRoutes);
app.use("/merchants",       merchantRoutes);
app.use("/payment-intents", paymentIntentRoutes);
app.use("/transactions",    transactionRoutes);
app.use("/webhooks",        webhookRoutes);

app.use((req, res) => {
  res.status(404).json({ error: `Route ${req.method} ${req.path} not found` });
});

app.use(errorHandler);

const PORT = process.env.PORT || 5000;
let server;

const start = async () => {
  await connectDB();
  await connectRedis();

  if (process.env.EMBEDDED_WORKER !== "false") {
    startWebhookWorker();
  }

  server = app.listen(PORT, "0.0.0.0", () => console.log(`Server running on port ${PORT}`));
};

const shutdown = async (signal) => {
  console.log(`${signal} received. Shutting down...`);
  try {
    await stopWebhookWorker();
    await webhookQueue.close();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await redis.quit().catch(() => {});
    await pool.end();
    process.exit(0);
  } catch (error) {
    console.error("Shutdown failed:", error);
    process.exit(1);
  }
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

start().catch((error) => {
  console.error("Server startup failed:", error);
  process.exit(1);
});
