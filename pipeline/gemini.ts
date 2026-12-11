import { readFile } from "node:fs/promises";
import { GoogleGenAI } from "@google/genai";
import { z } from "zod";
import { LlmInvoice } from "./schema.ts";

export const OCR_MODEL = process.env.GEMINI_OCR_MODEL ?? "gemini-3.5-flash";
export const LLM_MODEL = process.env.GEMINI_LLM_MODEL ?? "gemini-3.5-flash";

function client(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY manquante : copiez .env.example en .env et renseignez la clé.");
  return new GoogleGenAI({ apiKey });
}

const PAGE_SEP = "=====PAGE=====";

const OCR_PROMPT = `Transcris fidèlement ce document PDF en markdown, page par page, en séparant les pages par une ligne contenant exactement ${PAGE_SEP}.
Règles : recopie tout le texte visible tel quel, sans corriger, sans résumer, sans calculer. Garde les tableaux en tableaux markdown.
Annotation manuscrite, tampon ou texte barré : transcris-le entre crochets, par exemple [manuscrit : ...]. Texte illisible : [illisible]. N'invente rien.`;

/** Étape 1 : lecture du PDF par le modèle (vision), le PDF est envoyé en base64 sans stockage côté Google. */
export async function ocrPdf(path: string): Promise<{ pages: string[]; model: string }> {
  const data = (await readFile(path)).toString("base64");
  const res = await client().models.generateContent({
    model: OCR_MODEL,
    contents: [{ role: "user", parts: [{ inlineData: { mimeType: "application/pdf", data } }, { text: OCR_PROMPT }] }],
    config: { temperature: 0 },
  });
  const pages = (res.text ?? "").split(PAGE_SEP).map((p) => p.trim()).filter(Boolean);
  if (pages.length === 0) throw new Error("Lecture du PDF : réponse vide.");
  return { pages, model: OCR_MODEL };
}

const SYSTEM_PROMPT = `Tu extrais les données d'une facture fournisseur à partir du texte OCR fourni.
Règles impératives :
1. N'utilise QUE le texte fourni. N'invente rien. Ne calcule jamais une valeur absente (ne déduis pas un total à partir des lignes).
2. Champ absent, masqué ou illisible : value = null, evidence = null, et explique pourquoi dans doubt.
3. Valeur lue mais incertaine (caractères abîmés, texte recouvert par une annotation, ambiguïté) : donne la valeur et décris le doute dans doubt.
4. evidence : recopie mot pour mot un extrait court du texte OCR contenant la valeur.
5. Recopie les montants tels qu'imprimés, même s'ils te semblent faux : ne corrige pas les erreurs de calcul du document.
6. Nombres : notation décimale avec un point (1944.5). Dates : AAAA-MM-JJ ; une date JJ/MM/AA se lit jour/mois/année.
7. supplier_name = l'émetteur de la facture, jamais le client facturé. Si plusieurs noms d'émetteur coexistent, prends celui de l'en-tête et signale-le dans doubt.
8. lines = uniquement les produits ou services facturés (frais de port inclus s'ils forment une ligne), jamais les lignes de total.
9. Signale dans document_remarks les annotations manuscrites, tampons et incohérences visibles.`;

function toStrictJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json.$schema;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node && typeof node === "object") {
      const obj = node as Record<string, unknown>;
      if (obj.type === "object") obj.additionalProperties = false;
      Object.values(obj).forEach(walk);
    }
  };
  walk(json);
  return json;
}

/** Étape 2 : LLM en sortie structurée, puis validation Zod (avec 2 relances max si le JSON est invalide). */
export async function extractInvoice(ocrText: string): Promise<LlmInvoice> {
  const contents: { role: "user" | "model"; parts: { text: string }[] }[] = [
    { role: "user", parts: [{ text: `Texte OCR de la facture :\n\n${ocrText}` }] },
  ];
  const jsonSchema = toStrictJsonSchema(LlmInvoice);

  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await client().models.generateContent({
      model: LLM_MODEL,
      contents,
      config: {
        systemInstruction: SYSTEM_PROMPT,
        temperature: 0,
        responseMimeType: "application/json",
        responseJsonSchema: jsonSchema,
      },
    });
    const text = res.text ?? "";

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const result = LlmInvoice.safeParse(parsed);
    if (result.success) return result.data;

    const errors = parsed === undefined ? "JSON invalide" : z.prettifyError(result.error);
    console.warn(`  ↻ sortie non conforme au schéma (essai ${attempt}/3) : ${errors.split("\n")[0]}`);
    contents.push({ role: "model", parts: [{ text }] });
    contents.push({ role: "user", parts: [{ text: `Ta sortie ne respecte pas le schéma :\n${errors}\nCorrige-la sans inventer de valeur.` }] });
  }
  throw new Error("Le modèle n'a pas produit de sortie conforme après 3 essais.");
}
