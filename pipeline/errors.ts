/** Que faire quand l'appel à l'API échoue ? Fonction pure, testée dans checks.test.ts. */
export type Action = "fallback" | "retry" | "fail";

export function decide(err: unknown, hasCache: boolean): Action {
  const status = (err as { status?: number }).status ?? 0;
  // Clé invalide, modèle inconnu, requête refusée : le cache masquerait une panne de configuration.
  if ([400, 401, 403, 404].includes(status)) return "fail";
  if (hasCache) return "fallback"; // timeout, 429, 5xx : on sert le dernier résultat connu
  // Quota journalier épuisé : attendre 20 à 60 s ne sert à rien.
  if (/PerDay|per day/i.test((err as Error).message ?? "")) return "fail";
  return "retry";
}
