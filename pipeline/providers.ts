import { readFile } from "node:fs/promises";
import { GoogleGenAI } from "@google/genai";

/** Délai max par appel API (s) : au-delà, le CLI bascule sur le résultat en cache. */
export const API_TIMEOUT_S = Number(process.env.API_TIMEOUT_S ?? 20);

export type Msg = { role: "user" | "assistant"; text: string };

export interface Provider {
  name: string;
  ocrModel: string;
  llmModel: string;
  /** Étape 1 : PDF -> texte (une chaîne par page). */
  ocr(pdfPath: string): Promise<string[]>;
  /** Étape 2 : sortie structurée. Renvoie le JSON brut (texte), validé ensuite par Zod. */
  complete(system: string, messages: Msg[], schema: Record<string, unknown>): Promise<string>;
}

const PAGE_SEP = "=====PAGE=====";
const OCR_PROMPT = `Transcris fidèlement ce document PDF en markdown, page par page, en séparant les pages par une ligne contenant exactement ${PAGE_SEP}.
Règles : recopie tout le texte visible tel quel, sans corriger, sans résumer, sans calculer. Garde les tableaux en tableaux markdown.
Annotation manuscrite, tampon ou texte barré : transcris-le entre crochets, par exemple [manuscrit : ...]. Texte illisible : [illisible]. N'invente rien.`;

const splitPages = (text: string) => {
  const pages = text.split(PAGE_SEP).map((p) => p.trim()).filter(Boolean);
  if (pages.length === 0) throw new Error("Lecture du PDF : réponse vide.");
  return pages;
};
const b64 = async (path: string) => (await readFile(path)).toString("base64");

async function post(url: string, headers: Record<string, string>, body: unknown): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(API_TIMEOUT_S * 1000),
  });
  const text = await res.text();
  if (!res.ok) throw Object.assign(new Error(text.slice(0, 600)), { status: res.status });
  return JSON.parse(text);
}

const env = (name: string, fallback: string) => process.env[name] || fallback;

// --- Mistral : OCR dédié + sortie structurée (json_schema strict)
function mistral(key: string): Provider {
  const ocrModel = env("OCR_MODEL", "mistral-ocr-latest");
  const llmModel = env("LLM_MODEL", "mistral-medium-latest");
  const auth = { authorization: `Bearer ${key}` };
  return {
    name: "Mistral", ocrModel, llmModel,
    async ocr(path) {
      const r = await post("https://api.mistral.ai/v1/ocr", auth, {
        model: ocrModel,
        document: { type: "document_url", document_url: `data:application/pdf;base64,${await b64(path)}` },
      });
      return r.pages.map((p: { markdown: string }) => p.markdown);
    },
    async complete(system, messages, schema) {
      const r = await post("https://api.mistral.ai/v1/chat/completions", auth, {
        model: llmModel, temperature: 0,
        messages: [{ role: "system", content: system }, ...messages.map((m) => ({ role: m.role, content: m.text }))],
        response_format: { type: "json_schema", json_schema: { name: "invoice", schema, strict: true } },
      });
      return r.choices[0].message.content;
    },
  };
}

// --- OpenAI : le PDF est lu par le modèle (vision), sortie structurée json_schema strict
function openai(key: string): Provider {
  const ocrModel = env("OCR_MODEL", "gpt-4.1");
  const llmModel = env("LLM_MODEL", "gpt-4.1");
  const auth = { authorization: `Bearer ${key}` };
  const url = "https://api.openai.com/v1/chat/completions";
  return {
    name: "OpenAI", ocrModel, llmModel,
    async ocr(path) {
      const r = await post(url, auth, {
        model: ocrModel,
        messages: [{ role: "user", content: [
          { type: "file", file: { filename: "facture.pdf", file_data: `data:application/pdf;base64,${await b64(path)}` } },
          { type: "text", text: OCR_PROMPT },
        ] }],
      });
      return splitPages(r.choices[0].message.content ?? "");
    },
    async complete(system, messages, schema) {
      const r = await post(url, auth, {
        model: llmModel,
        messages: [{ role: "system", content: system }, ...messages.map((m) => ({ role: m.role, content: m.text }))],
        response_format: { type: "json_schema", json_schema: { name: "invoice", schema, strict: true } },
      });
      return r.choices[0].message.content;
    },
  };
}

// --- Anthropic (Claude) : PDF natif, sortie structurée via un outil imposé
function anthropic(key: string): Provider {
  const ocrModel = env("OCR_MODEL", "claude-sonnet-5-5");
  const llmModel = env("LLM_MODEL", "claude-sonnet-5-5");
  const headers = { "x-api-key": key, "anthropic-version": "2023-06-01" };
  const url = "https://api.anthropic.com/v1/messages";
  return {
    name: "Anthropic", ocrModel, llmModel,
    async ocr(path) {
      const r = await post(url, headers, {
        model: ocrModel, max_tokens: 8000,
        messages: [{ role: "user", content: [
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: await b64(path) } },
          { type: "text", text: OCR_PROMPT },
        ] }],
      });
      return splitPages(r.content.map((b: { text?: string }) => b.text ?? "").join(""));
    },
    async complete(system, messages, schema) {
      const r = await post(url, headers, {
        model: llmModel, max_tokens: 8000, system,
        messages: messages.map((m) => ({ role: m.role, content: m.text })),
        tools: [{ name: "invoice", description: "Enregistre la facture extraite.", input_schema: schema }],
        tool_choice: { type: "tool", name: "invoice" },
      });
      const block = r.content.find((b: { type: string }) => b.type === "tool_use");
      if (!block) throw new Error("Réponse sans sortie structurée.");
      return JSON.stringify(block.input);
    },
  };
}

// --- Google Gemini : PDF natif, sortie structurée responseJsonSchema
function gemini(key: string): Provider {
  const ocrModel = env("OCR_MODEL", "gemini-3.5-flash");
  const llmModel = env("LLM_MODEL", "gemini-3.5-flash");
  const ai = new GoogleGenAI({ apiKey: key });
  const abortSignal = () => AbortSignal.timeout(API_TIMEOUT_S * 1000);
  return {
    name: "Gemini", ocrModel, llmModel,
    async ocr(path) {
      const res = await ai.models.generateContent({
        model: ocrModel,
        contents: [{ role: "user", parts: [{ inlineData: { mimeType: "application/pdf", data: await b64(path) } }, { text: OCR_PROMPT }] }],
        config: { temperature: 0, abortSignal: abortSignal() },
      });
      return splitPages(res.text ?? "");
    },
    async complete(system, messages, schema) {
      const res = await ai.models.generateContent({
        model: llmModel,
        contents: messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.text }] })),
        config: { systemInstruction: system, temperature: 0, responseMimeType: "application/json", responseJsonSchema: schema, abortSignal: abortSignal() },
      });
      return res.text ?? "";
    },
  };
}

const PROVIDERS: Record<string, { keyVar: string; make: (key: string) => Provider }> = {
  mistral: { keyVar: "MISTRAL_API_KEY", make: mistral },
  openai: { keyVar: "OPENAI_API_KEY", make: openai },
  anthropic: { keyVar: "ANTHROPIC_API_KEY", make: anthropic },
  gemini: { keyVar: "GEMINI_API_KEY", make: gemini },
};

/** Le fournisseur se déduit du .env : la première clé renseignée gagne (ou LLM_PROVIDER pour forcer). */
export function pickProvider(): Provider {
  const forced = process.env.LLM_PROVIDER?.toLowerCase();
  const names = forced ? [forced] : Object.keys(PROVIDERS);
  for (const n of names) {
    const p = PROVIDERS[n];
    if (!p) throw new Error(`LLM_PROVIDER inconnu : ${n} (valeurs : ${Object.keys(PROVIDERS).join(", ")}).`);
    const key = process.env[p.keyVar];
    if (key) return p.make(key);
    if (forced) throw new Error(`${p.keyVar} est vide alors que LLM_PROVIDER=${forced}.`);
  }
  throw new Error("Aucune clé API : copiez .env.example en .env et renseignez UNE clé (Mistral, OpenAI, Anthropic ou Gemini).");
}
