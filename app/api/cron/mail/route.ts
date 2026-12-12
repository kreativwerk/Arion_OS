import { NextRequest, NextResponse } from "next/server";
import { withApi } from "@/lib/api-error";
import { getDb } from "@/lib/db";
import { antwortWache } from "@/lib/antwort-wache";
import { notifyNewDrafts } from "@/lib/draft-notify";
import { sendFreigegebene } from "@/lib/draft-freigabe";
import { ladeDriveAnhaenge } from "@/lib/draft-drive-files";
import { signPendingDrafts } from "@/lib/draft-sign";
import { runMailFetch } from "@/lib/mail-fetch";
import { runPostfachRegeln } from "@/lib/postfach-regeln";
import { tagesberichtFaellig } from "@/lib/tagesbericht";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Mail-Abruf + Postfach-Archiv. Täglich über Vercel Cron (vercel.json) und –
 * für ein aktuelles Postfach – alle 10 Minuten über Supabase pg_cron
 * (siehe docs/INTEGRATIONEN.md, Abschnitt Postfach).
 * Vercel schickt automatisch `Authorization: Bearer ${CRON_SECRET}`,
 * wenn die Umgebungsvariable CRON_SECRET gesetzt ist.
 *
 * `?nur=senden` lädt Drive-Anhänge von Entwürfen nach (lib/draft-drive-files.ts)
 * und verschickt die im Claude-Chat freigegebenen Entwürfe (lib/draft-freigabe.ts) –
 * so kann Claude beides sofort anstoßen, ohne einen kompletten Mail-Abruf.
 */
export const GET = withApi(async (req: NextRequest) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "CRON_SECRET fehlt – bitte als Umgebungsvariable setzen, sonst bleibt der Cron-Endpunkt gesperrt." },
      { status: 401 }
    );
  }
  if (req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Ungültiges Cron-Secret." }, { status: 401 });
  }
  // maxDuration 60 s: 50 s Budget, Rest als Puffer für den Abschluss
  // Neue Claude-Entwürfe zuerst melden – das dauert Sekunden, der Abruf nimmt den Rest
  const d = await getDb();
  const start = Date.now();
  if (req.nextUrl.searchParams.get("nur") === "senden") {
    const sign = await signPendingDrafts(d, start + 12_000).catch((e) => ({ unterschrieben: 0, fehler: [String(e)] }));
    // Drive-Anhänge auch für normale Entwürfe nachladen, damit sie in der App sofort dranhängen
    const driveAnhaenge = await ladeDriveAnhaenge(d, { deadline: start + 30_000 }).catch((e) => ({ geladen: 0, fehler: [String(e)], offen: 0 }));
    const versand = await sendFreigegebene(d, start + 45_000).catch((e) => ({ gesendet: 0, fehler: [String(e)] }));
    return NextResponse.json({ versand, drive_anhaenge: driveAnhaenge, unterschrieben: sign.unterschrieben, unterschrift_fehler: sign.fehler });
  }
  // `?nur=regeln`: nur die Postfach-Regeln (z. B. um den Bestand schneller einzusortieren)
  if (req.nextUrl.searchParams.get("nur") === "regeln") {
    const regeln = await runPostfachRegeln(d, { deadline: start + 50_000 }).catch((e) => ({ fehler: [String(e)] }));
    return NextResponse.json({ postfach_regeln: regeln });
  }
  // Unterschrifts-Aufträge vor der Meldung erledigen, damit der Push den fertigen Anhang zählt
  const sign = await signPendingDrafts(d, start + 12_000).catch((e) => ({ unterschrieben: 0, fehler: [String(e)] }));
  // Anhänge aus Google Drive an Entwürfe nachladen (höchstens bis Sekunde 16)
  const driveAnhaenge = await ladeDriveAnhaenge(d, { deadline: start + 16_000 }).catch((e) => ({ geladen: 0, fehler: [String(e)], offen: 0 }));
  // Im Chat freigegebene Claude-Entwürfe verschicken (höchstens bis Sekunde 20)
  const versand = await sendFreigegebene(d, start + 20_000).catch((e) => ({ gesendet: 0, fehler: [String(e)] }));
  const entwuerfe = await notifyNewDrafts(d).catch(() => ({ gemeldet: 0 }));
  // Tagesbericht ab 9 Uhr (Berlin), einmal pro Tag – Push + Mail (lib/tagesbericht.ts)
  const bericht = await tagesberichtFaellig(d).catch((e) => ({ gesendet: false, grund: e instanceof Error ? e.message : String(e) }));
  // Abruf bekommt den Rest bis Sekunde 42 (vorher: 12 s Unterschrift + 30 s Abruf)
  const res = await runMailFetch({ push: true, deadline: start + 42_000 });
  // Postfach-Regeln: automatische Mails in Ordner sortieren / weiterleiten (lib/postfach-regeln.ts)
  const regeln = await runPostfachRegeln(d, { deadline: start + 50_000 }).catch((e) => ({ fehler: [String(e)] }));
  // Antwort-Wächter nach dem Abruf: neue Antworten melden, nach 5 Tagen erinnern (lib/antwort-wache.ts)
  const wache = await antwortWache(d).catch((e) => ({ fehler: e instanceof Error ? e.message : String(e) }));
  return NextResponse.json({
    ...res,
    antwort_wache: wache,
    postfach_regeln: regeln,
    freigegeben_gesendet: versand.gesendet,
    freigabe_fehler: versand.fehler,
    drive_anhaenge: driveAnhaenge,
    entwuerfe_gemeldet: entwuerfe.gemeldet,
    unterschrieben: sign.unterschrieben,
    unterschrift_fehler: sign.fehler,
    tagesbericht: bericht,
  });
});

/** pg_cron (net.http_post) ruft per POST auf – gleiche Logik. */
export const POST = GET;
