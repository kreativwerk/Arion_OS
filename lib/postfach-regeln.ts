import type { DB } from "@/lib/db";
import { accountsFromDb, accountsFromEnv } from "@/lib/mail-fetch";
import { openImap } from "@/lib/mail-archive";
import { forwardBlock, forwardSubject, type FolderInfo } from "@/lib/mail-parts";
import { entscheide, zielOrdner, type PostfachRegel, type RegelMail } from "@/lib/postfach-regeln-logik";

export type { PostfachRegel } from "@/lib/postfach-regeln-logik";
import { sendDraft } from "@/lib/mail-send";

/**
 * Postfach-Regeln: sortiert automatische Mails (Amazon-Routen, Arion-OS-Meldungen,
 * Mercedes, Newsletter …) aus dem Posteingang in Ordner und leitet ausgewählte
 * Mails als Kopie weiter. Gilt für alle in Arion OS verbundenen Postfächer –
 * auch die, bei denen der Anbieter keine eigenen Filterregeln zulässt.
 *
 * Es wird nie etwas gelöscht: Mails werden per IMAP MOVE nur in einen Ordner
 * verschoben (der Ordner wird bei Bedarf unter dem Posteingang angelegt).
 * Die Archivzeile in `mails` zieht mit um (Ordner + neue UID), damit das
 * Archiv keine Dubletten bekommt.
 *
 * Weiterleitungen gehen nur für Mails, die NACH dem Anlegen der Regel
 * eingegangen sind – alte Mails werden nur einsortiert, nie nachträglich verschickt.
 */

export const REGEL_TAGE = Number(process.env.POSTFACH_REGEL_TAGE || 45);
const MAX_PRO_LAUF = 400;
const MAX_WEITERLEITUNGEN = 10;

export type RegelErgebnis = { verschoben: number; weitergeleitet: number; offen: number; fehler: string[] };

export async function runPostfachRegeln(d: DB, opts: { deadline: number; tage?: number }): Promise<RegelErgebnis> {
  const out: RegelErgebnis = { verschoben: 0, weitergeleitet: 0, offen: 0, fehler: [] };
  const regeln = (await d.all<PostfachRegel>("SELECT * FROM postfach_regeln WHERE aktiv = 1 ORDER BY sort, id")).map((r) => ({
    ...r,
    id: Number(r.id),
    aktiv: Number(r.aktiv),
    sort: Number(r.sort),
  }));
  if (!regeln.length) return out;

  const cutoff = new Date(Date.now() - (opts.tage ?? REGEL_TAGE) * 86_400_000).toISOString();
  const mails = await d.all<RegelMail>(
    `SELECT id, account, folder, uid, uidvalidity, from_addr, subject, date FROM mails
     WHERE upper(folder) = 'INBOX' AND date >= ? ORDER BY id DESC LIMIT 6000`,
    [cutoff]
  );

  // Schon erledigte Weiterleitungen
  const ids = mails.map((m) => Number(m.id));
  const erledigt = new Set<string>();
  const schonVerschoben = new Set<number>(); // Versuch lief schon – nicht endlos wiederholen
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = await d.all<{ mail_id: number; regel_id: number; aktion: string }>(
      `SELECT mail_id, regel_id, aktion FROM postfach_regel_log WHERE mail_id IN (${chunk.map(() => "?").join(",")})`,
      chunk
    );
    for (const r of rows) {
      if (r.aktion === "weitergeleitet") erledigt.add(`${r.mail_id}:${r.regel_id}`);
      else if (r.aktion === "verschoben") schonVerschoben.add(Number(r.mail_id));
    }
  }

  // Pro Konto: Ziele sammeln
  const moves = new Map<string, { mail: RegelMail; regel: PostfachRegel; name: string }[]>();
  const forwards: { mail: RegelMail; regel: PostfachRegel; an: string[] }[] = [];
  for (const m of mails) {
    const e = entscheide(regeln, m);
    for (const w of e.weiterleiten) {
      if (!erledigt.has(`${m.id}:${w.regel.id}`)) forwards.push({ mail: m, regel: w.regel, an: w.an });
    }
    if (e.ordner && !schonVerschoben.has(Number(m.id))) {
      const list = moves.get(m.account) || [];
      list.push({ mail: m, regel: e.ordner.regel, name: e.ordner.name });
      moves.set(m.account, list);
    }
  }

  // Erst weiterleiten (aus dem Posteingang, solange die UID noch stimmt), dann verschieben.
  // Mails mit noch offener Weiterleitung bleiben bis zum nächsten Lauf im Posteingang.
  for (const f of forwards.slice(0, MAX_WEITERLEITUNGEN)) {
    if (Date.now() > opts.deadline) break;
    try {
      if (await weiterleiten(d, f.mail, f.regel, f.an)) out.weitergeleitet++;
    } catch (e) {
      out.fehler.push(`Weiterleiten #${f.mail.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
    erledigt.add(`${f.mail.id}:${f.regel.id}`);
  }
  const wartet = new Set(forwards.filter((f) => !erledigt.has(`${f.mail.id}:${f.regel.id}`)).map((f) => Number(f.mail.id)));
  for (const [label, items] of moves) {
    const rest = items.filter((it) => !wartet.has(Number(it.mail.id)));
    if (rest.length) moves.set(label, rest);
    else moves.delete(label);
  }

  const hints: string[] = [];
  const accounts = [...(await accountsFromDb(d, hints)), ...accountsFromEnv()];
  let budget = MAX_PRO_LAUF;
  for (const [label, items] of moves) {
    if (Date.now() > opts.deadline || budget <= 0) {
      out.offen += items.length;
      continue;
    }
    const acc = accounts.find((a) => a.label === label);
    if (!acc) {
      out.fehler.push(`${label}: Postfach nicht verbunden.`);
      continue;
    }
    const batch = items.slice(0, budget);
    out.offen += items.length - batch.length;
    budget -= batch.length;
    try {
      out.verschoben += await verschiebe(d, acc, batch, opts.deadline);
    } catch (e) {
      out.fehler.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (hints.length) out.fehler.push(...hints);
  return out;
}

async function verschiebe(
  d: DB,
  acc: Parameters<typeof openImap>[0],
  items: { mail: RegelMail; regel: PostfachRegel; name: string }[],
  deadline: number
): Promise<number> {
  const client = openImap(acc);
  let n = 0;
  try {
    await client.connect();
    const list = (await client.list()) as (FolderInfo & { delimiter?: string })[];
    const ziele = new Map<string, { path: string; neu: boolean }>();
    for (const it of items) if (!ziele.has(it.name)) ziele.set(it.name, zielOrdner(list, it.name));
    for (const z of ziele.values()) {
      if (z.neu) {
        await client.mailboxCreate(z.path).catch(() => null); // existiert er schon, ist das auch gut
        z.neu = false;
      }
    }

    const lock = await client.getMailboxLock("INBOX");
    try {
      const mb = client.mailbox;
      const uidValidity = mb && typeof mb !== "boolean" ? String(mb.uidValidity) : "";
      const byZiel = new Map<string, typeof items>();
      for (const it of items) {
        if (it.mail.uidvalidity !== uidValidity) continue; // Posteingang wurde neu aufgebaut – Archiv holt das nach
        const path = ziele.get(it.name)!.path;
        byZiel.set(path, [...(byZiel.get(path) || []), it]);
      }
      for (const [path, group] of byZiel) {
        for (let i = 0; i < group.length; i += 100) {
          if (Date.now() > deadline) return n;
          const chunk = group.slice(i, i + 100);
          const res = await client.messageMove(chunk.map((c) => c.mail.uid).join(","), path, { uid: true });
          const map = res && typeof res !== "boolean" ? res.uidMap : undefined;
          const destValidity = res && typeof res !== "boolean" && res.uidValidity ? String(res.uidValidity) : "";
          for (const c of chunk) {
            const neu = map?.get(Number(c.mail.uid));
            if (neu && destValidity) {
              // Archivzeile zieht mit um; gibt es die Zielzeile schon, bleibt die alte stehen
              await d
                .run("UPDATE mails SET folder = ?, uid = ?, uidvalidity = ? WHERE id = ?", [path, neu, destValidity, c.mail.id])
                .catch(() => null);
            } else {
              await d.run("UPDATE mails SET folder = ? WHERE id = ?", [path, c.mail.id]).catch(() => null);
            }
            await d
              .run("INSERT INTO postfach_regel_log (mail_id, regel_id, aktion, ziel) VALUES (?,?,?,?) ON CONFLICT DO NOTHING", [
                c.mail.id,
                c.regel.id,
                "verschoben",
                path,
              ])
              .catch(() => null);
            n++;
          }
        }
      }
    } finally {
      lock.release();
    }
    await client.logout();
  } catch (e) {
    try {
      await client.logout();
    } catch {
      /* bereits getrennt */
    }
    throw e;
  }
  return n;
}

/** Kopie als Weiterleitung über das Postfach, in dem die Mail liegt (mit Anhängen). */
async function weiterleiten(d: DB, mail: RegelMail, regel: PostfachRegel, an: string[]): Promise<boolean> {
  // Zuerst eintragen – so geht eine Mail auch bei Doppel-Lauf nie zweimal raus
  const claim = await d.all<{ id: number }>(
    "INSERT INTO postfach_regel_log (mail_id, regel_id, aktion, ziel) VALUES (?,?,?,?) ON CONFLICT DO NOTHING RETURNING id",
    [mail.id, regel.id, "weitergeleitet", an.join(", ")]
  );
  if (!claim.length) return false;
  const acc = await d.get<{ id: number }>("SELECT id FROM mail_accounts WHERE label = ?", [mail.account]);
  if (!acc) throw new Error(`Postfach „${mail.account}“ fehlt.`);
  const voll = await d.get<{ from_addr: string; to_addr: string; cc_addr: string; subject: string; date: string; body_text: string }>(
    "SELECT from_addr, to_addr, cc_addr, subject, date, body_text FROM mails WHERE id = ?",
    [mail.id]
  );
  if (!voll) throw new Error("Mail nicht mehr im Archiv.");
  const body = `Automatisch weitergeleitet (Postfach-Regel „${regel.name}“).\n\n${forwardBlock(voll)}`;
  const draftId = await d.insert(
    `INSERT INTO mail_drafts (account_id, to_addr, subject, body_text, forward_mail_id, source, note, status)
     VALUES (?,?,?,?,?,?,?,?)`,
    [acc.id, an.join(", "), forwardSubject(voll.subject || ""), body, mail.id, "regel", `Postfach-Regel ${regel.id}`, "entwurf"]
  );
  const res = await sendDraft(d, draftId);
  if (!res.ok) {
    await d.run("UPDATE postfach_regel_log SET fehler = ? WHERE mail_id = ? AND regel_id = ? AND aktion = 'weitergeleitet'", [
      res.error ?? res.status,
      mail.id,
      regel.id,
    ]);
    throw new Error(res.error ?? res.status);
  }
  return true;
}
