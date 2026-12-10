import { readFile } from "node:fs/promises";
import { Mistral } from "@mistralai/mistralai";
import { z } from "zod";
import { LlmInvoice } from "./schema.ts";

export const OCR_MODEL = process.env.MISTRAL_OCR_MODEL ?? "mistral-ocr-latest";
export const LLM_MODEL = process.env.MISTRAL_LLM_MODEL ?? "mistral-medium-latest";

function client(): Mistral {
  const apiKey = process.env.MISTRAL_API_KEY;
  if (!apiKey) throw new Error("MISTRAL_API_KEY manquante : copiez .env.example en .env et renseignez la clé.");
  return new Mistral({ apiKey });
}

/** Étape 1 : OCR. Le PDF est envoyé en base64 (pas de stockage côté Mistral). */
export async function ocrPdf(path: string): Promise<{ pages: string[]; model: string }> {
  const b64 = (await readFile(path)).toString("base64");
  const res = await client().ocr.process({
    model: OCR_MODEL,
    document: { type: "document_url", documentUrl: `data:application/pdf;base64,${b64}` },
  });
  return { pages: res.pages.map((p) => p.markdown), model: res.model };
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
  const messages: { role: "system" | "user" | "assistant"; content: string }[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `Texte OCR de la facture :\n\n${ocrText}` },
  ];
  const jsonSchema = toStrictJsonSchema(LlmInvoice);

  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await client().chat.complete({
      model: LLM_MODEL,
      temperature: 0,
      messages,
      responseFormat: {
        type: "json_schema",
        jsonSchema: { name: "invoice", schemaDefinition: jsonSchema, strict: true },
      },
    });
    const raw = res.choices?.[0]?.message?.content;
    const text = typeof raw === "string" ? raw : (raw ?? []).map((c) => ("text" in c ? c.text : "")).join("");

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
    messages.push({ role: "assistant", content: text });
    messages.push({ role: "user", content: `Ta sortie ne respecte pas le schéma :\n${errors}\nCorrige-la sans inventer de valeur.` });
  }
  throw new Error("Le modèle n'a pas produit de sortie conforme après 3 essais.");
}
