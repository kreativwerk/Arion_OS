import type { FolderInfo } from "./mail-parts";

/** Reine Regel-Logik der Postfach-Regeln (ohne Netzwerk, testbar). Siehe lib/postfach-regeln.ts. */

export type PostfachRegel = {
  id: number;
  name: string;
  konten: string;
  von: string;
  betreff: string;
  ordner: string;
  weiterleiten: string;
  aktiv: number;
  sort: number;
  created_at: string;
};

export type RegelMail = {
  id: number;
  account: string;
  folder: string;
  uid: number;
  uidvalidity: string;
  from_addr: string;
  subject: string;
  date: string | null;
};

/** Zeilen oder Kommas trennen Einträge; leer und Groß/Klein egal. */
export function liste(s: string | null | undefined): string[] {
  return String(s || "")
    .split(/[\n,;]+/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
}

export function giltFuerKonto(regel: Pick<PostfachRegel, "konten">, account: string): boolean {
  const k = liste(regel.konten);
  return k.length === 0 || k.includes("*") || k.includes(account.toLowerCase());
}

/** Eine Regel greift, wenn der Absender ODER der Betreff einen der Einträge enthält. */
export function regelPasst(regel: PostfachRegel, mail: Pick<RegelMail, "account" | "from_addr" | "subject">): boolean {
  if (!regel.aktiv || !giltFuerKonto(regel, mail.account)) return false;
  const von = (mail.from_addr || "").toLowerCase();
  const betreff = (mail.subject || "").toLowerCase();
  return liste(regel.von).some((v) => von.includes(v)) || liste(regel.betreff).some((b) => betreff.includes(b));
}

export type Entscheidung = { ordner: { regel: PostfachRegel; name: string } | null; weiterleiten: { regel: PostfachRegel; an: string[] }[] };

/**
 * Erste passende Regel mit Ordner bestimmt das Ziel (Reihenfolge: sort, id).
 * Weiterleitungen sammeln sich aus allen passenden Regeln – aber nur für Mails,
 * die nach dem Anlegen der Regel eingegangen sind.
 */
export function entscheide(regeln: PostfachRegel[], mail: RegelMail): Entscheidung {
  const passend = [...regeln].sort((a, b) => a.sort - b.sort || a.id - b.id).filter((r) => regelPasst(r, mail));
  const mitOrdner = passend.find((r) => r.ordner.trim());
  const weiterleiten = passend
    .filter((r) => liste(r.weiterleiten).length && istNachRegel(mail.date, r.created_at))
    .map((r) => ({ regel: r, an: liste(r.weiterleiten) }));
  return { ordner: mitOrdner ? { regel: mitOrdner, name: mitOrdner.ordner.trim() } : null, weiterleiten };
}

/** Zeitstempel aus SQLite („2026-12-12 08:30:00“) oder Postgres („… 08:30:00.12+00“) lesen. */
export function zeit(s: string | null | undefined): number {
  if (!s) return NaN;
  let t = String(s).trim().replace(" ", "T");
  if (/[+-]\d{2}$/.test(t)) t += ":00";
  else if (!/(Z|[+-]\d{2}:?\d{2})$/.test(t)) t += "Z";
  return Date.parse(t);
}

function istNachRegel(mailDate: string | null, regelDate: string): boolean {
  const m = zeit(mailDate);
  const r = zeit(regelDate);
  return Number.isFinite(m) && Number.isFinite(r) && m >= r;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9äöüß]/g, "");

/**
 * Zielordner auf dem Server finden: gleicher Name (ohne Leerzeichen/Sonderzeichen)
 * irgendwo – bevorzugt direkt unter dem Posteingang. Sonst neuer Unterordner
 * des Posteingangs (Trennzeichen vom Server).
 */
export function zielOrdner(list: (FolderInfo & { delimiter?: string })[], name: string): { path: string; neu: boolean } {
  const want = norm(name);
  const leaf = (p: string, d: string) => p.split(d || "/").pop() || p;
  const treffer = list.filter((f) => norm(leaf(f.path, f.delimiter || "/")) === want && !f.flags?.has("\\Noselect"));
  const unterInbox = treffer.find((f) => f.path.toUpperCase().startsWith("INBOX"));
  if (unterInbox || treffer[0]) return { path: (unterInbox || treffer[0]).path, neu: false };
  const inbox = list.find((f) => f.path.toUpperCase() === "INBOX");
  const delim = inbox?.delimiter || "/";
  return { path: `INBOX${delim}${name}`, neu: true };
}
