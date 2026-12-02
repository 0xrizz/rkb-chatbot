import { check } from "k6";
import http from "k6/http";
import { textSummary } from "https://jslib.k6.io/k6-summary/0.1.0/index.js";

const n8nBase = (__ENV.N8N_WEBHOOK_URL || "").replace(/\/+$/, "");
const pdfBase = (__ENV.PDF_WORKER_URL || "").replace(/\/+$/, "");

export const options = {
  vus: 5,
  iterations: 20,
  thresholds: {
    "http_req_duration{endpoint:pola_a_ack}": ["p(99)<50"],
    "http_req_duration{endpoint:pdf_generate}": ["p(95)<200"],
    http_req_failed: ["rate<0.01"],
  },
};

export default function () {
  // Unique update_id per VU/iteration so Redis SET NX EX 900 exercises full ingress writes.
  const updateId = 1000000000 + __VU * 100000 + __ITER;

  const polaRes = http.post(
    `${n8nBase}/webhook/tg`,
    JSON.stringify({
      update_id: updateId,
      message: {
        message_id: updateId,
        chat: { id: 999000 + __VU, type: "private" },
        text: "/start",
      },
    }),
    {
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": __ENV.TELEGRAM_WEBHOOK_SECRET || "",
        "Content-Type": "application/json",
      },
      tags: { endpoint: "pola_a_ack" },
    },
  );
  check(polaRes, {
    "pola_a_ack status is 200": (r) => r.status === 200,
  });

  const pdfRes = http.post(
    `${pdfBase}/invoice/generate`,
    JSON.stringify({
      order_id: `RKB-K6-${updateId}`,
      customer_name: "k6 Smoke",
      total_idr: 120000,
      items: [{ sku: "ARG-NS-100", qty: 1, price_idr: 120000 }],
    }),
    {
      headers: {
        Authorization: `Bearer ${__ENV.INVOICE_API_SECRET || ""}`,
        "Content-Type": "application/json",
      },
      tags: { endpoint: "pdf_generate" },
    },
  );
  check(pdfRes, {
    "pdf_generate status is 200": (r) => r.status === 200,
  });
}

export function handleSummary(data) {
  return {
    stdout: textSummary(data, { indent: " ", enableColors: true }),
    "scripts/k6/preprod-sla-summary.json": JSON.stringify(data, null, 2),
  };
}
