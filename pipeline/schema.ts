import { z } from "zod";

/* -------------------------------------------------------------------------
 * 1. Ce que l'on demande au LLM (sortie structurée).
 *    Chaque champ porte sa valeur, l'extrait du texte OCR d'où elle vient
 *    (evidence) et un éventuel doute exprimé par le modèle.
 * ---------------------------------------------------------------------- */
const llmField = <T extends z.ZodType>(value: T) =>
  z.object({
    value: value.nullable(),
    evidence: z
      .string()
      .nullable()
      .describe("Extrait court recopié mot pour mot du texte OCR d'où vient la valeur. null si value est null."),
    doubt: z
      .string()
      .nullable()
      .describe("Pourquoi la lecture n'est pas certaine (texte recouvert, abîmé, ambigu). null si aucune hésitation."),
  });

export const LlmInvoice = z.object({
  supplier_name: llmField(z.string()),
  invoice_number: llmField(z.string()),
  invoice_date: llmField(z.string().describe("Format AAAA-MM-JJ")),
  currency: z.string().nullable().describe("Code ISO, ex. EUR"),
  lines: z.array(
    z.object({
      description: llmField(z.string()),
      quantity: llmField(z.number()),
      unit_price: llmField(z.number().describe("Prix unitaire HT")),
      line_total: llmField(z.number().describe("Total HT de la ligne tel qu'imprimé")),
    }),
  ),
  total_ht: llmField(z.number()),
  vat_rate: llmField(z.number().describe("Taux de TVA en pourcentage, ex. 20")),
  vat_amount: llmField(z.number()),
  total_ttc: llmField(z.number()),
  document_remarks: z
    .array(z.string())
    .describe("Particularités visibles : annotations manuscrites, tampons, zones masquées, incohérences."),
});
export type LlmInvoice = z.infer<typeof LlmInvoice>;

/* -------------------------------------------------------------------------
 * 2. Ce que produit le pipeline après contrôles (le JSON livré à l'interface).
 *    - fiable     : lu, retrouvé dans le texte, cohérent avec les calculs
 *    - a_verifier : lu mais douteux ou incohérent -> un humain doit regarder
 *    - illisible  : non lu de façon fiable -> value = null, jamais inventé
 * ---------------------------------------------------------------------- */
export const FieldStatus = z.enum(["fiable", "a_verifier", "illisible"]);
export type FieldStatus = z.infer<typeof FieldStatus>;

const field = <T extends z.ZodType>(value: T) =>
  z.object({
    value: value.nullable(),
    status: FieldStatus,
    /** Lecture proposée par le modèle quand elle est douteuse (value reste null). */
    candidate: value.nullable(),
    /** Passage du document d'où vient la donnée (traçabilité). */
    evidence: z.string().nullable(),
    warnings: z.array(z.string()),
  });

const NumberField = field(z.number());
const TextField = field(z.string());
export type NumberField = z.infer<typeof NumberField>;
export type TextField = z.infer<typeof TextField>;
export type AnyField = NumberField | TextField;

export const InvoiceLine = z.object({
  description: TextField,
  quantity: NumberField,
  unit_price: NumberField,
  line_total: NumberField,
});
export type InvoiceLine = z.infer<typeof InvoiceLine>;

export const Warning = z.object({
  /** Chemin du champ concerné, ex. "lines[1].line_total" ou "document". */
  path: z.string(),
  level: z.enum(["a_verifier", "illisible"]),
  message: z.string(),
});
export type Warning = z.infer<typeof Warning>;

export const InvoiceResult = z.object({
  source: z.object({
    file: z.string(),
    pages: z.number().int().positive(),
    ocr_model: z.string(),
    llm_model: z.string(),
    extracted_at: z.string(),
    /** Présent si l'API n'a pas répondu : ce résultat vient du cache (extraction précédente du même fichier). */
    fallback_reason: z.string().optional(),
  }),
  status: z.enum(["fiable", "a_verifier"]),
  supplier_name: TextField,
  invoice_number: TextField,
  invoice_date: TextField,
  currency: z.string().nullable(),
  lines: z.array(InvoiceLine),
  totals: z.object({
    total_ht: NumberField,
    vat_rate: NumberField,
    vat_amount: NumberField,
    total_ttc: NumberField,
  }),
  warnings: z.array(Warning),
  document_remarks: z.array(z.string()),
  /** Texte lu par l'OCR, conservé pour la traçabilité. */
  ocr_text: z.string(),
});
export type InvoiceResult = z.infer<typeof InvoiceResult>;
