const API = "https://generativelanguage.googleapis.com/v1beta";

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
      /^models\/gemini/i.test(model.name || "") &&
      /flash/i.test(model.name || "") &&
      !/(image|audio|tts|embedding|live|veo|pro|preview|experimental|exp)/i.test(model.name || "")
    )
    .map(model => model.name.replace(/^models\//, ""));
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
    if (body.action === "generate") {
      const result = await generate(body);
      return json(200, result);
    }
    return json(400, { error: "Ação inválida." });
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : 500;
    return json(status, {
      error: error.message || "Erro interno na função Gemini.",
      ...(error.detail ? { detail: error.detail } : {})
    });
  }
};
