import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { claudeBrain, ExpenseAgent } from "../src/expenses/agent.js";
import { matchPhoto, photoWindow, type PhotoReceipt, type PhotoRef, type PhotoSource } from "../src/expenses/photos.js";
import { RunStore } from "../src/expenses/runs.js";
import { expensesConfig, fakeClaude, FakeMailbox, parseMime } from "./expenses-helpers.js";

const NOW = Date.UTC(2026, 11, 6, 9);
const IVANA = "Ivana Nikolić <ivana@racunovodstvo.example>";
const JPEG = (label: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(label)]);

/** A Photos library in memory: what each photo shows decides what the fake Claude reads on it. */
class FakePhotos implements PhotoSource {
  lists: { from: Date; to: Date }[] = [];
  exported: string[] = [];
  constructor(readonly photos: (PhotoRef & { shows: string })[]) {}
  async list(from: Date, to: Date) {
    this.lists.push({ from, to });
    return this.photos.filter((p) => p.date >= from && p.date <= to);
  }
  async export(refs: PhotoRef[], dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    return refs.map((ref, i) => {
      const file = path.join(dir, `photo-${i}.jpg`);
      fs.writeFileSync(file, JPEG(this.photos.find((p) => p.id === ref.id)!.shows));
      this.exported.push(ref.id);
      return { ref, path: file };
    });
  }
}

/** Reads each image the agent sends: "receipt|Merchant|total|currency" or anything else for a non-receipt. */
function readPhotos(params: Anthropic.Beta.MessageCreateParamsNonStreaming) {
  const blocks = params.messages[0]!.content as Anthropic.Beta.BetaContentBlockParam[];
  const images = blocks.filter((b) => b.type === "image") as Anthropic.Beta.BetaImageBlockParam[];
  return {
    photos: images.map((img, index) => {
      const shows = Buffer.from((img.source as { data: string }).data, "base64").subarray(4).toString();
      const [kind, merchant, total, currency] = shows.split("|");
      return kind === "receipt"
        ? { index, is_receipt: true, merchant: merchant!, date: "", total: total!, currency: currency! }
        : { index, is_receipt: false, merchant: "", date: "", total: "", currency: "" };
    }),
  };
}

const LIST = {
  is_receipt_request: true,
  period: "2026-11",
  expenses: [
    { vendor: "Tosca Geneva", description: "Restaurant", date: "2026-11-12", amount: "1000.00", currency: "CHF", source_text: "12.11. TOSCA GENEVA 1.000,00 CHF" },
    { vendor: "Molino La Praille", description: "Restaurant", date: "2026-11-14", amount: "86.50", currency: "CHF", source_text: "14.11. MOLINO LA PRAILLE 86,50 CHF" },
    // A subscription: its receipt is never a photo, so your photos are not searched for it.
    { vendor: "OPENAI *CHATGPT", description: "", date: "2026-11-20", amount: "100.00", currency: "USD", source_text: "20.11. OPENAI 100 USD" },
  ],
  other_requests: "",
};

function setup(photos: FakePhotos) {
  const cfg = expensesConfig({ photos: { enabled: true }, browser: { enabled: false } });
  const mailbox = new FakeMailbox();
  mailbox.addMail({ from: IVANA, subject: "Računi / Studeni", text: "Fale računi za Toscu i Molino.", at: NOW - 3_600_000 });
  const claude = fakeClaude({ extract: () => LIST, choose: () => ({ candidate_id: "", attachments: [], receipt_amount: "", receipt_currency: "", receipt_date: "", invoice_number: "", confidence: "low", reason: "none" }), photos: readPhotos });
  const runs = new RunStore(path.join(cfg.dataDirAbs, "expenses", "runs"));
  let clock = NOW;
  const agent = () =>
    new ExpenseAgent({ cfg, mailbox, brain: claudeBrain(claude.client, cfg, "Bea"), portals: null, renderer: null, photos, runs, notify: async () => [], stagingRoot: path.join(cfg.dataDirAbs, "st"), now: () => new Date((clock += 1000)) });
  return { cfg, mailbox, claude, agent, runs };
}

const at = (iso: string) => new Date(iso);

test("photo windows: a day before the charge to the end of the second day after; wider only on request", () => {
  const w = photoWindow("2026-11-12", 1, 2, "Europe/Zagreb");
  assert.equal(w.from.toISOString(), "2026-11-10T23:00:00.000Z");
  assert.equal(w.to.toISOString(), "2026-11-14T22:59:59.999Z");
  const wide = photoWindow("2026-11-12", 1, 14, "Europe/Zagreb");
  assert.equal(wide.to.toISOString(), "2026-11-26T22:59:59.999Z");
});

test("a photo matches by total and merchant; a single total-only or name-only match waits for review", () => {
  const exp = { vendor: "Tosca Geneva", description: "", date: "2026-11-12", amount: 1000, currency: "CHF", sourceText: "" };
  const r = (id: string, merchant: string, total: number | null, currency = "CHF"): PhotoReceipt => ({ ref: { id, date: new Date(), filename: `${id}.jpg` }, path: "", merchant, date: "", total, currency });
  assert.equal(matchPhoto(exp, [r("a", "Migros", 1000), r("b", "TOSCA Ristorante", 1000)], new Set())?.receipt.ref.id, "b");
  assert.equal(matchPhoto(exp, [r("b", "TOSCA Ristorante", 1000)], new Set())?.sure, true);
  assert.equal(matchPhoto(exp, [r("a", "Unreadable", 1000)], new Set())?.sure, false);
  assert.equal(matchPhoto(exp, [r("b", "Tosca", 980)], new Set())?.sure, false);
  assert.equal(matchPhoto(exp, [r("b", "Tosca", 1000, "EUR")], new Set())?.sure, false, "another currency is not the same total");
  assert.equal(matchPhoto(exp, [r("b", "TOSCA", 1000)], new Set(["b"])), null, "a photo used for another charge is not used again");
  assert.equal(matchPhoto(exp, [r("a", "Migros", 12)], new Set()), null);
});

test("a receipt that exists only as a photo is found around the charge date, filed by month and attached; other photos are only read, never kept", async () => {
  const photos = new FakePhotos([
    { id: "P1", date: at("2026-11-12T20:15:00Z"), filename: "IMG_4001.HEIC", shows: "receipt|TOSCA Ristorante Genève|1000.00|CHF" },
    { id: "P2", date: at("2026-11-12T19:00:00Z"), filename: "IMG_4000.HEIC", shows: "people at dinner" },
    { id: "P3", date: at("2026-11-14T13:00:00Z"), filename: "IMG_4010.HEIC", shows: "lake view" },
    // Six days after the Molino charge: outside the first search.
    { id: "P4", date: at("2026-11-20T09:00:00Z"), filename: "IMG_4100.HEIC", shows: "receipt|Molino La Praille|86.50|CHF" },
  ]);
  const h = setup(photos);
  const run = await h.agent().run("dashboard");

  const tosca = run.lines.find((l) => l.vendor === "Tosca Geneva")!;
  assert.equal(tosca.status, "found_photo");
  assert.equal(tosca.include, true);
  assert.deepEqual(tosca.source, { kind: "photo", id: "P1", filename: "IMG_4001.HEIC", date: "2026-11-12T20:15:00.000Z" });
  const folder = path.join(h.cfg.expenses!.receiptsDir, "2026", "11 November");
  assert.deepEqual(fs.readdirSync(folder), ["01 2026-11-12 Tosca Geneva 1000.00 CHF.jpg"], "only the receipt photo is saved");

  const molino = run.lines.find((l) => l.vendor === "Molino La Praille")!;
  assert.equal(molino.status, "not_found");
  assert.equal(molino.photoSearch, "narrow");
  assert.match(molino.note, /Not in your photos from 13 Nov to 16 Nov\. A wider search needs your OK\./);
  assert.ok(run.steps.some((s) => /To also search photos up to 14 days after, allow it on the dashboard or run: npm run expenses -- photos-wide/.test(s.text)));
  assert.ok(!photos.exported.includes("P4"), "nothing beyond the first window is looked at without your OK");
  const openai = run.lines.find((l) => l.vendorId === "openai")!;
  assert.equal(openai.status, "not_found");
  assert.equal(openai.photoSearch, undefined);
  assert.equal(photos.lists.length, 2, "photos searched for the two restaurants only");

  const draft = parseMime(h.mailbox.drafts.get(run.draft!.id)!.raw);
  assert.deepEqual(draft.files.map((f) => [f.filename, f.type]), [["01 2026-11-12 Tosca Geneva 1000.00 CHF.jpg", "image/jpeg"]]);

  // You allow the wider search: only photos not yet seen are read, and the draft is updated.
  const sentBefore = photos.exported.length;
  const wide = await h.agent().widePhotoSearch(h.runs.get(run.id)!);
  const molinoAfter = wide.lines.find((l) => l.vendor === "Molino La Praille")!;
  assert.equal(molinoAfter.status, "found_photo");
  assert.equal(molinoAfter.photoSearch, "wide");
  assert.deepEqual(photos.exported.slice(sentBefore), ["P4"], "photos already read in the first search are not sent again");
  assert.equal(h.mailbox.updates, 1, "the same draft is rewritten");
  assert.equal(parseMime(h.mailbox.drafts.get(wide.draft!.id)!.raw).files.length, 2);
  assert.equal(wide.status, "completed_with_gaps", "the OpenAI charge is still missing");
  await assert.rejects(() => h.agent().widePhotoSearch(h.runs.get(run.id)!), /No receipt in this run is waiting/);
});

test("with photos off, nothing is read from the library", async () => {
  const photos = new FakePhotos([{ id: "P1", date: at("2026-11-12T20:15:00Z"), filename: "IMG.HEIC", shows: "receipt|Tosca|1000.00|CHF" }]);
  const h = setup(photos);
  (h.cfg.expenses!.photos as { enabled: boolean }).enabled = false;
  const run = await h.agent().run("dashboard");
  assert.equal(photos.lists.length, 0);
  assert.equal(run.lines[0]!.status, "not_found");
});

test("a receipt photo read while searching for one expense still matches another, without being sent again", async () => {
  // Tosca and Molino on the same afternoon: the Tosca search reads both photos first.
  const photos = new FakePhotos([
    { id: "T", date: at("2026-11-25T12:20:00Z"), filename: "IMG_6664.HEIC", shows: "receipt|TOSCA Ristorante|1000.00|CHF" },
    { id: "M", date: at("2026-11-25T12:31:00Z"), filename: "IMG_6665.HEIC", shows: "receipt|Molino La Praille|36.00|CHF" },
  ]);
  const h = setup(photos);
  h.claude.calls.length = 0;
  const list = {
    is_receipt_request: true,
    period: "2026-11",
    expenses: [
      { vendor: "Tosca Geneva", description: "", date: "2026-11-25", amount: "1000.00", currency: "CHF", source_text: "a" },
      { vendor: "Molino La Praille", description: "", date: "2026-11-26", amount: "36.00", currency: "CHF", source_text: "b" },
    ],
    other_requests: "",
  };
  const claude = fakeClaude({ extract: () => list, choose: () => ({ candidate_id: "", attachments: [], receipt_amount: "", receipt_currency: "", receipt_date: "", invoice_number: "", confidence: "low", reason: "none" }), photos: readPhotos });
  const agent = new ExpenseAgent({ cfg: h.cfg, mailbox: h.mailbox, brain: claudeBrain(claude.client, h.cfg, "Bea"), portals: null, renderer: null, photos, runs: h.runs, notify: async () => [], stagingRoot: path.join(h.cfg.dataDirAbs, "st2"), now: () => new Date(NOW) });
  const run = await agent.run("dashboard");
  assert.deepEqual(run.lines.map((l) => [l.vendor, l.status]), [["Tosca Geneva", "found_photo"], ["Molino La Praille", "found_photo"]]);
  const sent = claude.calls.filter((c) => c.kind === "photos").flatMap((c) => (c.params.messages[0]!.content as Anthropic.Beta.BetaContentBlockParam[]).filter((b) => b.type === "image"));
  assert.equal(sent.length, 2, "each photo is shown to Claude once");
  assert.deepEqual(photos.exported, ["T", "M", "M"], "the Molino photo is exported again, not read again");
  assert.ok(fs.existsSync(run.lines[1]!.files[0]!.path));
});
