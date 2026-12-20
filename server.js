import express from "express";
import cors from "cors";
import helmet from "helmet";
import dotenv from "dotenv";
import crypto from "node:crypto";
import { Signer } from "@mancho.devs/authorizer";

dotenv.config();

const app = express();
app.use(helmet());
app.use(cors({
  origin: (process.env.ALLOWED_ORIGINS || "").split(",").map(x => x.trim()).filter(Boolean),
  methods: ["GET", "POST"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));
app.use(express.json({ limit: "1mb" }));

const PORT = Number(process.env.PORT || 3000);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;

// Demo storage only: data is lost when the Render instance restarts/redeploys.
// Connect PostgreSQL before using this for real customer orders.
const orders = new Map();
const seenWebhookTransactions = new Set();

function adminOnly(req, res, next) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "") || "";
  if (!ADMIN_TOKEN || !token) return res.status(401).json({ error: "Unauthorized" });
  const a = Buffer.from(token);
  const b = Buffer.from(ADMIN_TOKEN);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

function getPackages() {
  try {
    const value = JSON.parse(process.env.PACKAGES_JSON || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function finikConfigMissing() {
  const required = [
    "FINIK_API_KEY", "FINIK_PRIVATE_PEM", "FINIK_ACCOUNT_ID",
    "FINIK_QR_NAME", "PUBLIC_SERVER_URL", "SHOP_SUCCESS_URL"
  ];
  return required.filter(key => !process.env[key]);
}

app.get("/", (_req, res) => res.json({ service: "NURS DANAT KG API", status: "running" }));
app.get("/health", (_req, res) => res.json({ ok: true }));

app.get("/api/config", (_req, res) => {
  const packages = getPackages();
  res.json({
    shopName: "NURS DANAT KG",
    finikConfigured: finikConfigMissing().length === 0,
    packages: Object.entries(packages).map(([id, item]) => ({
      id, label: item.label, amount: item.amount
    }))
  });
});

// Client sends packageId, never a trusted price. Price comes from PACKAGES_JSON on Render.
app.post("/api/orders", (req, res) => {
  const { playerId, nickname, packageId } = req.body || {};
  if (!playerId || !packageId) {
    return res.status(400).json({ error: "playerId and packageId are required" });
  }
  const pkg = getPackages()[String(packageId)];
  if (!pkg || !Number.isFinite(Number(pkg.amount)) || Number(pkg.amount) <= 0) {
    return res.status(400).json({ error: "Unknown packageId or package price is not configured" });
  }

  const id = crypto.randomUUID();
  const order = {
    id,
    playerId: String(playerId).slice(0, 40),
    nickname: String(nickname || "").slice(0, 60),
    packageId: String(packageId).slice(0, 60),
    packageLabel: String(pkg.label || packageId).slice(0, 80),
    amount: Number(pkg.amount),
    status: "pending",
    createdAt: new Date().toISOString(),
    finikPaymentId: null,
    paymentUrl: null
  };
  orders.set(id, order);
  res.status(201).json({ order });
});

app.get("/api/orders/:id", (req, res) => {
  const order = orders.get(req.params.id);
  if (!order) return res.status(404).json({ error: "Order not found" });
  res.json({ order });
});

// Finik Web SDK: POST /v1/payment. Keep the private key only in Render Environment.
app.post("/api/payments/finik/create", async (req, res) => {
  try {
    const { orderId } = req.body || {};
    const order = orders.get(String(orderId || ""));
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (order.status !== "pending") {
      return res.status(409).json({ error: "Order is not pending" });
    }

    const missing = finikConfigMissing();
    if (missing.length) {
      return res.status(503).json({ error: "Finik settings are incomplete", missing });
    }

    const baseUrl = process.env.FINIK_ENV === "beta"
      ? "https://beta.api.acquiring.averspay.kg"
      : "https://api.acquiring.averspay.kg";
    const host = new URL(baseUrl).host;
    const timestamp = Date.now().toString();
    const paymentId = crypto.randomUUID();
    const path = "/v1/payment";
    const webhookUrl = `${process.env.PUBLIC_SERVER_URL.replace(/\/$/, "")}/api/webhooks/finik`;

    const body = {
      Amount: order.amount,
      CardType: "FINIK_QR",
      PaymentId: paymentId,
      RedirectUrl: process.env.SHOP_SUCCESS_URL,
      Lang: "ky",
      Data: {
        accountId: process.env.FINIK_ACCOUNT_ID,
        name_en: process.env.FINIK_QR_NAME,
        webhookUrl,
        description: `NURS DANAT KG order ${order.id}`
      }
    };

    const requestData = {
      httpMethod: "POST",
      path,
      headers: {
        Host: host,
        "x-api-key": process.env.FINIK_API_KEY,
        "x-api-timestamp": timestamp
      },
      queryStringParameters: undefined,
      body
    };
    const signature = await new Signer(requestData).sign(
      process.env.FINIK_PRIVATE_PEM.replace(/\\n/g, "\n")
    );

    const upstream = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": process.env.FINIK_API_KEY,
        "x-api-timestamp": timestamp,
        signature
      },
      body: JSON.stringify(body),
      redirect: "manual"
    });

    if (upstream.status !== 302) {
      const details = await upstream.text();
      console.error("Finik create payment error:", upstream.status, details);
      return res.status(502).json({
        error: "Finik did not return the expected payment redirect",
        providerStatus: upstream.status
      });
    }
    const paymentUrl = upstream.headers.get("location");
    if (!paymentUrl || !paymentUrl.startsWith("https://")) {
      return res.status(502).json({ error: "Finik payment URL is missing or invalid" });
    }

    order.finikPaymentId = paymentId;
    order.paymentUrl = paymentUrl;
    order.status = "payment_created";
    orders.set(order.id, order);
    res.json({ orderId: order.id, paymentUrl });
  } catch (error) {
    console.error("Finik create payment failed:", error);
    res.status(500).json({ error: "Could not create Finik payment" });
  }
});

// Verify Finik's signed webhook before changing an order to paid.
app.post("/api/webhooks/finik", async (req, res) => {
  try {
    const signature = req.headers.signature;
    const timestamp = req.headers["x-api-timestamp"];
    const publicKey = process.env.FINIK_PUBLIC_KEY;
    if (!signature || !timestamp || !publicKey) {
      return res.status(401).json({ error: "Webhook verification settings/headers missing" });
    }

    const timestampNumber = Number(timestamp);
    if (!Number.isFinite(timestampNumber) || Math.abs(Date.now() - timestampNumber) > 5 * 60 * 1000) {
      return res.status(401).json({ error: "Webhook timestamp outside allowed window" });
    }

    const requestHeaders = { Host: req.get("host") };
    for (const [key, value] of Object.entries(req.headers)) {
      if (key.toLowerCase().startsWith("x-api-") && typeof value === "string") {
        requestHeaders[key] = value;
      }
    }
    const requestData = {
      httpMethod: "POST",
      path: "/api/webhooks/finik",
      headers: requestHeaders,
      queryStringParameters: undefined,
      body: req.body
    };

    const valid = await new Signer(requestData).verify(publicKey, signature);
    if (!valid) return res.status(401).json({ error: "Invalid Finik webhook signature" });

    const payload = req.body || {};
    const transactionKey = String(payload.transactionId || payload.id || "");
    if (!transactionKey) return res.status(400).json({ error: "Webhook transaction ID missing" });
    if (seenWebhookTransactions.has(transactionKey)) return res.status(200).json({ ok: true, duplicate: true });

    const paymentId = String(payload.fields?.paymentId || "");
    const order = [...orders.values()].find(item => item.finikPaymentId === paymentId);
    if (!order) return res.status(404).json({ error: "Matching order not found" });

    const paidAmount = Number(payload.amount ?? payload.fields?.amount);
    if (String(payload.status || "").toLowerCase() !== "succeeded" || paidAmount !== order.amount) {
      return res.status(400).json({ error: "Payment status or amount does not match order" });
    }

    seenWebhookTransactions.add(transactionKey);
    order.status = "paid";
    order.paidAt = new Date().toISOString();
    order.finikTransactionId = transactionKey;
    orders.set(order.id, order);
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error("Finik webhook verification failed:", error);
    return res.status(500).json({ error: "Webhook processing failed" });
  }
});

app.get("/api/admin/orders", adminOnly, (_req, res) => {
  res.json({
    orders: [...orders.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  });
});

app.post("/api/admin/orders/:id/review", adminOnly, (req, res) => {
  const order = orders.get(req.params.id);
  if (!order) return res.status(404).json({ error: "Order not found" });
  const { decision } = req.body || {};
  if (!["approve", "reject"].includes(decision)) {
    return res.status(400).json({ error: "decision must be approve or reject" });
  }
  if (decision === "approve" && order.status !== "paid") {
    return res.status(409).json({ error: "Only a verified paid order can be approved" });
  }
  order.status = decision === "approve" ? "approved" : "rejected";
  order.reviewedAt = new Date().toISOString();
  orders.set(order.id, order);
  res.json({ order });
});

app.listen(PORT, () => console.log(`NURS DANAT KG API listening on ${PORT}`));
