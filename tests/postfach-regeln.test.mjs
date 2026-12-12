// Tests ohne Netzwerk für die Postfach-Regeln (Sortieren + Weiterleiten).
// Aufruf: npm run test:postfach-regeln
import { test } from "node:test";
import assert from "node:assert/strict";
import { entscheide, giltFuerKonto, liste, regelPasst, zeit, zielOrdner } from "../lib/postfach-regeln-logik.ts";

const regel = (o) => ({
  id: 1,
  name: "R",
  konten: "*",
  von: "",
  betreff: "",
  ordner: "",
  weiterleiten: "",
  aktiv: 1,
  sort: 100,
  created_at: "2026-12-12 08:00:00",
  ...o,
});
const mail = (o) => ({
  id: 9,
  account: "admin@arion-logistics.de",
  folder: "INBOX",
  uid: 5,
  uidvalidity: "1",
  from_addr: "Amazon <flex-scheduling@amazon.com>",
  subject: "Route Offer für Montag",
  date: "2026-12-12T09:00:00.000Z",
  ...o,
});

test("liste trennt Zeilen, Kommas, Semikolons und ignoriert Groß/Klein", () => {
  assert.deepEqual(liste("A@x.de\n b.de ; ,c"), ["a@x.de", "b.de", "c"]);
  assert.deepEqual(liste(""), []);
});

test("Konten: * oder leer gilt überall, sonst nur genannte", () => {
  assert.equal(giltFuerKonto({ konten: "*" }, "X"), true);
  assert.equal(giltFuerKonto({ konten: "" }, "X"), true);
  assert.equal(giltFuerKonto({ konten: "Info@arion-logistics.de, admin@arion-logistics.de" }, "info@arion-logistics.de"), true);
  assert.equal(giltFuerKonto({ konten: "admin@arion-logistics.de" }, "israfil.topi@arion-logistics.de"), false);
});

test("Regel passt über Absender oder Betreff, inaktive nie", () => {
  assert.equal(regelPasst(regel({ von: "flex-scheduling" }), mail({})), true);
  assert.equal(regelPasst(regel({ betreff: "route offer" }), mail({ from_addr: "x@y.de" })), true);
  assert.equal(regelPasst(regel({ von: "mercedes-benz.com" }), mail({})), false);
  assert.equal(regelPasst(regel({ von: "flex", aktiv: 0 }), mail({})), false);
  assert.equal(regelPasst(regel({}), mail({})), false, "leere Regel greift nicht");
});

test("Erste Regel mit Ordner gewinnt, Weiterleitungen sammeln sich", () => {
  const regeln = [
    regel({ id: 2, sort: 20, von: "amazon.com", ordner: "Amazon Routen" }),
    regel({ id: 1, sort: 10, betreff: "route offer", weiterleiten: "fili@x.de, halim@x.de" }),
    regel({ id: 3, sort: 30, von: "amazon.com", ordner: "Anderes", weiterleiten: "z@x.de" }),
  ];
  const e = entscheide(regeln, mail({}));
  assert.equal(e.ordner?.name, "Amazon Routen");
  assert.deepEqual(e.weiterleiten.map((w) => w.regel.id), [1, 3]);
  assert.deepEqual(e.weiterleiten[0].an, ["fili@x.de", "halim@x.de"]);
});

test("Alte Mails werden nur einsortiert, nie nachträglich weitergeleitet", () => {
  const r = regel({ von: "flex", ordner: "Amazon Routen", weiterleiten: "fili@x.de", created_at: "2026-12-12 10:00:00.5+00" });
  const alt = entscheide([r], mail({ date: "2026-12-12T09:00:00.000Z" }));
  assert.equal(alt.ordner?.name, "Amazon Routen");
  assert.equal(alt.weiterleiten.length, 0);
  const neu = entscheide([r], mail({ date: "2026-12-12T10:05:00.000Z" }));
  assert.equal(neu.weiterleiten.length, 1);
  assert.equal(entscheide([r], mail({ date: null })).weiterleiten.length, 0);
});

test("Zeitstempel aus SQLite und Postgres", () => {
  assert.equal(zeit("2026-12-12 10:00:00"), Date.parse("2026-12-12T10:00:00Z"));
  assert.equal(zeit("2026-12-12 10:00:00.5+00"), Date.parse("2026-12-12T10:00:00.5Z"));
  assert.equal(zeit("2026-12-12T11:00:00+01:00"), Date.parse("2026-12-12T10:00:00Z"));
  assert.ok(Number.isNaN(zeit(null)));
});

test("Zielordner: vorhandenen Ordner finden (auch ohne Leerzeichen), sonst unter INBOX anlegen", () => {
  const list = [
    { path: "INBOX", delimiter: "/" },
    { path: "INBOX/Amazon Routen", delimiter: "/" },
    { path: "BestellungenVersand", delimiter: "/" },
    { path: "Rechnungen", delimiter: "/" },
    { path: "INBOX/Rechnungen", delimiter: "/" },
  ];
  assert.deepEqual(zielOrdner(list, "Amazon Routen"), { path: "INBOX/Amazon Routen", neu: false });
  assert.deepEqual(zielOrdner(list, "Bestellungen Versand"), { path: "BestellungenVersand", neu: false });
  assert.deepEqual(zielOrdner(list, "Rechnungen"), { path: "INBOX/Rechnungen", neu: false });
  assert.deepEqual(zielOrdner(list, "Newsletter Werbung"), { path: "INBOX/Newsletter Werbung", neu: true });
  assert.deepEqual(zielOrdner([{ path: "INBOX", delimiter: "." }], "Neu"), { path: "INBOX.Neu", neu: true });
});
