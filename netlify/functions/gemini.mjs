import { getStore } from "@netlify/blobs";
import { createHash, randomUUID } from "node:crypto";

const API = "https://generativelanguage.googleapis.com/v1beta";
const WEEKLY_LIMIT = 3;
const usageStore = getStore("claquete-weekly-usage");

const PREFERRED = [
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.5-flash",
  "gemini-flash-latest",
  "gemini-2.5-flash"
];

function json(statusCode, body) {
  return new Response(JSON.stringify(body), {
    status: statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

function isoWeek(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function nextWeekReset() {
  const now = new Date();
  const day = now.getUTCDay() || 7;
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + (8 - day)));
  return next.toISOString();
}

async function clientKey(request) {
  const ip = request.headers.get("x-nf-client-connection-ip") ||
    (request.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  if (!ip) throw Object.assign(new Error("Não foi possível identificar a conexão para aplicar o limite semanal."), { status: 503 });
  return createHash("sha256").update("claquete-weekly-v1:" + ip).digest("hex");
}

async function changeUsage(key, change) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const current = await usageStore.getWithMetadata(key, { consistency: "strong", type: "json" });
    const week = isoWeek();
    const old = current?.data?.week === week
      ? current.data
      : { week, used: 0, reservations: [] };
    const next = change(old);
    if (next === null) return { record: old, changed: false };
    const options = current?.etag ? { onlyIfMatch: current.etag } : { onlyIfNew: true };
    const result = await usageStore.setJSON(key, next, options);
    if (result.modified) return { record: next, changed: true };
  }
  throw Object.assign(new Error("O controle de uso está ocupado. Tente novamente em instantes."), { status: 503 });
}

async function reserveGeneration(request) {
  const key = await clientKey(request);
  const reservationId = randomUUID();
  const result = await changeUsage(key, old => {
    if (old.used >= WEEKLY_LIMIT) return null;
    return {
      week: isoWeek(),
      used: old.used + 1,
      reservations: [...(old.reservations || []), reservationId],
      inflight: old.inflight || []
    };
  });
  if (!result.changed) {
    throw Object.assign(new Error("Você já utilizou os 3 roteiros desta semana. O limite será renovado na próxima segunda-feira."), {
      status: 429,
      remaining: 0,
      resetAt: nextWeekReset()
    });
  }
  return {
    reservationId,
    remaining: Math.max(0, WEEKLY_LIMIT - result.record.used),
    limit: WEEKLY_LIMIT,
    resetAt: nextWeekReset()
  };
}

async function finishGeneration(request, reservationId, success) {
  if (typeof reservationId !== "string" || reservationId.length > 80) {
    throw Object.assign(new Error("Reserva de geração inválida."), { status: 400 });
  }
  const key = await clientKey(request);
  const result = await changeUsage(key, old => {
    const reservations = old.reservations || [];
    const inflight = old.inflight || [];
    if (!reservations.includes(reservationId) && !inflight.includes(reservationId)) return null;
    return {
      ...old,
      used: success ? old.used : Math.max(0, old.used - 1),
      reservations: reservations.filter(id => id !== reservationId),
      inflight: inflight.filter(id => id !== reservationId)
    };
  });
  if (!result.changed) {
    throw Object.assign(new Error("A reserva expirou ou já foi finalizada."), { status: 409 });
  }
  return { remaining: Math.max(0, WEEKLY_LIMIT - result.record.used), limit: WEEKLY_LIMIT, resetAt: nextWeekReset() };
}

async function verifyReservation(request, reservationId) {
  if (typeof reservationId !== "string" || reservationId.length > 80) {
    throw Object.assign(new Error("Geração sem reserva válida. Atualize a página e tente novamente."), { status: 403 });
  }
  const key = await clientKey(request);
  const result = await changeUsage(key, old => {
    const reservations = old.reservations || [];
    const inflight = old.inflight || [];
    if (!reservations.includes(reservationId) || inflight.includes(reservationId)) return null;
    return {
      ...old,
      reservations: reservations.filter(id => id !== reservationId),
      inflight: [...inflight, reservationId]
    };
  });
  if (!result.changed) {
    throw Object.assign(new Error("Reserva inválida, expirada ou já utilizada."), { status: 403 });
  }
}

function modelRank(name) {
  const index = PREFERRED.indexOf(name);
  if (index >= 0) return index;
  if (/flash/i.test(name) && !/(preview|experimental|exp)/i.test(name)) {
    const lite = /lite/i.test(name) ? 1 : 0;
    return 20 + lite;
  }
  return 100;
}

async function google(path, options = {}) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw Object.assign(new Error("GEMINI_API_KEY não configurada no Netlify."), { status: 500 });
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      "x-goog-api-key": key,
      ...(options.headers || {})
    }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data?.error?.message || `Google Gemini respondeu HTTP ${response.status}.`;
    throw Object.assign(new Error(message), { status: response.status });
  }
  return data;
}

async function availableModels() {
  const data = await google("/models?pageSize=1000");
  const names = (data.models || [])
    .filter(model =>
      (model.supportedGenerationMethods || []).includes("generateContent") &&
      /^models\\/gemini/i.test(model.name || "") &&
      /flash/i.test(model.name || "") &&
      !/(image|audio|tts|embedding|live|veo|pro|preview|experimental|exp)/i.test(model.name || "")
    )
    .map(model => model.name.replace(/^models\\//, ""));
  return [...new Set(names)].sort((a, b) => modelRank(a) - modelRank(b) || b.localeCompare(a, undefined, { numeric: true }));
}

async function generate({ prompt, json: wantsJson, model }) {
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw Object.assign(new Error("O texto do pedido está vazio."), { status: 400 });
  }
  if (prompt.length > 30000) {
    throw Object.assign(new Error("O pedido ultrapassa o limite permitido."), { status: 413 });
  }

  const models = await availableModels();
  if (!models.length) throw Object.assign(new Error("Nenhum modelo Gemini Flash compatível foi encontrado para esta chave."), { status: 503 });
  const ordered = model && models.includes(model)
    ? [model, ...models.filter(name => name !== model)]
    : models;

  const failures = [];
  for (const name of ordered.slice(0, 8)) {
    try {
      const generationConfig = { temperature: 0.8, maxOutputTokens: 8192 };
      if (wantsJson) generationConfig.responseMimeType = "application/json";
      const data = await google(`/models/${encodeURIComponent(name)}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig
        })
      });
      const text = (data.candidates?.[0]?.content?.parts || [])
        .map(part => part.text || "")
        .join("");
      if (!text.trim()) throw new Error("O Gemini retornou uma resposta vazia.");
      return { text, model: name };
    } catch (error) {
      failures.push(`${name}: ${error.message}`);
      if (![400, 403, 404, 429, 500, 503].includes(error.status)) throw error;
    }
  }
  throw Object.assign(new Error("Nenhum modelo Flash conseguiu atender ao pedido."), {
    status: 503,
    detail: failures.join(" | ")
  });
}

export default async (request) => {
  if (request.method !== "POST") return json(405, { error: "Método não permitido." });
  try {
    const body = await request.json();
    if (body.action === "models") {
      const models = await availableModels();
      return json(200, { models });
    }
    if (body.action === "reserve") {
      return json(200, await reserveGeneration(request));
    }
    if (body.action === "finish") {
      return json(200, await finishGeneration(request, body.reservationId, body.success === true));
    }
    if (body.action === "generate") {
      await verifyReservation(request, body.reservationId);
      const result = await generate(body);
      return json(200, result);
    }
    return json(400, { error: "Ação inválida." });
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : 500;
    return json(status, {
      error: error.message || "Erro interno na função Gemini.",
      ...(error.detail ? { detail: error.detail } : {}),
      ...(error.remaining !== undefined ? { remaining: error.remaining } : {}),
      ...(error.resetAt ? { resetAt: error.resetAt } : {})
    });
  }
};
