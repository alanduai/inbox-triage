import fs from "node:fs";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import type { LoadedConfig } from "../config.js";
import { gmailLink } from "../gmail/links.js";
import type { ParsedMessage } from "../gmail/parse.js";
import { safeFileName as safeName } from "../util/files.js";
import { log } from "../util/time.js";
import type { ExpensesConfig } from "./config.js";
import { buildMime, draftBody, mimeTypeFor, replySubject } from "./draft.js";
import { extractRequest, finalizeExtraction, looksLikeRequest, readableAttachment, type ExtractInput, type ModelExtraction } from "./extract.js";
import { chooseReceipt, finalizeChoice, reviewReason, type ModelChoice } from "./match.js";
import type { Notifier } from "./notify.js";
import { assignDocuments, readableFile, readDocuments, type DocReceipt } from "./files.js";
import { matchPhoto, photoWindow, readReceipts, type PhotoReceipt, type PhotoRef, type PhotoSource } from "./photos.js";
import { PORTALS } from "./portals/guard.js";
import { emailAsHtml, isImage, isPdf, monthFolder, receiptFileName, removeStale, saveReceipt } from "./receipts.js";
import { newRunId, type RunStore } from "./runs.js";
import { receiptQueries, scoreCandidate, searchWindow } from "./search.js";
import type { Candidate, Expense, ExpenseLine, ExpenseRun, MailboxApi, PortalFetcher, Renderer, RunStep } from "./types.js";
import { adHocVendor, resolveVendor, vendorList, type VendorProfile } from "./vendors.js";

/** The two judgment calls the agent asks Claude to make. Everything else is fixed code. */
export interface Brain {
  extract(input: ExtractInput): Promise<{ result: ModelExtraction; model: string; unread: string[] }>;
  choose(expense: Expense, vendorName: string, candidates: Candidate[]): Promise<ModelChoice>;
  // Keeps only the photos that show a receipt, with what is printed on them.
  readPhotos(photos: { ref: PhotoRef; path: string }[]): Promise<PhotoReceipt[]>;
  // Reads seller, date and total from files you hand over (PDFs, pictures).
  readDocuments(files: string[]): Promise<DocReceipt[]>;
}

export function claudeBrain(client: Anthropic, cfg: LoadedConfig, company: string): Brain {
  return {
    extract: (input) => extractRequest(client, cfg, input),
    choose: (expense, vendorName, candidates) => chooseReceipt(client, cfg, company, expense, vendorName, candidates),
    readPhotos: (photos) => readReceipts(client, cfg, photos),
    readDocuments: (files) => readDocuments(client, cfg, files),
  };
}

export interface AgentDeps {
  cfg: LoadedConfig;
  mailbox: MailboxApi;
  brain: Brain;
  portals: PortalFetcher | null;
  renderer: Renderer | null;
  // The Apple Photos library, for receipts that exist only as photos; null when that is off.
  photos?: PhotoSource | null;
  runs: RunStore;
  notify: Notifier;
  // Portal downloads wait here until they are filed. Under the private data folder.
  stagingRoot: string;
  now?: () => Date;
}

const MAX_REQUEST_CANDIDATES = 10;
const MAX_EXTRACT_CALLS = 4;
const MAX_IDS_PER_QUERY = 15;
const MAX_CANDIDATES = 5;
const MIN_SCORE = 2;

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function expensesConfig(cfg: LoadedConfig): ExpensesConfig {
  if (!cfg.expenses) throw new Error('The expenses agent is not set up: add an "expenses" section to config.json (see config.example.json).');
  return cfg.expenses;
}

/**
 * The monthly run: find Ivana's latest expenses email, read which receipts she is missing, find
 * each one in Gmail (or on Amazon.de, Claude or OpenAI when Gmail has nothing), file them in the
 * month folder, and save a reply to her with the receipts attached as a Gmail draft. It never sends.
 */
export class ExpenseAgent {
  private readonly x: ExpensesConfig;
  private readonly vendors: VendorProfile[];
  private readonly now: () => Date;
  onUpdate: ((run: ExpenseRun) => void) | null = null;

  constructor(private readonly d: AgentDeps) {
    this.x = expensesConfig(d.cfg);
    this.vendors = vendorList(this.x.vendors);
    this.now = d.now ?? (() => new Date());
  }

  private get account(): string {
    return this.x.gmail.account ?? this.d.cfg.gmail.account;
  }

  private save(run: ExpenseRun): void {
    this.d.runs.save(run);
    this.onUpdate?.(run);
  }

  newRun(trigger: ExpenseRun["trigger"]): ExpenseRun {
    const now = this.now();
    const run: ExpenseRun = {
      id: newRunId(now),
      trigger,
      startedAt: now.toISOString(),
      finishedAt: null,
      status: "running",
      period: "",
      request: null,
      lines: [],
      folder: "",
      draft: null,
      draftOutdated: false,
      steps: [],
      error: "",
      summary: "",
    };
    this.save(run);
    return run;
  }

  async run(trigger: ExpenseRun["trigger"], existing?: ExpenseRun): Promise<ExpenseRun> {
    const run = existing ?? this.newRun(trigger);
    const step = (text: string, level: RunStep["level"] = "info") => {
      run.steps.push({ at: this.now().toISOString(), level, text });
      this.save(run);
    };
    try {
      await this.execute(run, step);
    } catch (err) {
      run.status = "failed";
      run.error = msg(err);
      run.summary = `The run failed: ${run.error}`;
      step(run.error, "error");
      log("expenses run failed", err);
    } finally {
      run.finishedAt = this.now().toISOString();
      this.save(run);
      await this.d.portals?.close().catch(() => undefined);
      await this.d.renderer?.close().catch(() => undefined);
      fs.rmSync(path.join(this.d.stagingRoot, run.id), { recursive: true, force: true });
    }
    await this.tell(run);
    return run;
  }

  private async tell(run: ExpenseRun): Promise<void> {
    const month = run.period || "this month";
    const n = run.lines.length;
    const attached = attachedLines(run).length;
    const title = `Expenses ${month}`;
    const message =
      run.status === "failed"
        ? `The expenses run failed. Open the dashboard for details.`
        : run.status === "no_request"
          ? `No expenses email from ${this.x.accountant.name} found.`
          : `${attached} of ${n} receipts in the draft to ${this.x.accountant.name}${run.draft ? "" : " (no draft saved)"}. ${run.lines.filter((l) => l.status === "needs_review").length} to review, ${run.lines.filter((l) => l.status === "not_found" || l.status === "login_required" || l.status === "error").length} missing.`;
    const channels = await this.d.notify({ title, message }).catch(() => []);
    if (channels.length) {
      run.steps.push({ at: this.now().toISOString(), level: "info", text: `Notified you (${channels.join(", ")}).` });
      this.save(run);
    }
  }

  private async execute(run: ExpenseRun, step: (text: string, level?: RunStep["level"]) => void): Promise<void> {
    step(`Looking for ${this.x.accountant.name}'s latest expenses email (last ${this.x.requestLookbackDays} days).`);
    const found = await this.findRequest(step);
    if (!found) {
      run.status = "no_request";
      run.summary = `No expenses email from ${this.x.accountant.name} in the last ${this.x.requestLookbackDays} days.`;
      step(run.summary, "warn");
      return;
    }
    const { message, extraction, unread } = found;
    run.period = extraction.period;
    run.folder = monthFolder(this.x.receiptsDir, run.period, this.x.monthFolder);
    run.request = {
      messageId: message.id,
      threadId: message.threadId,
      rfc822MessageId: message.rfc822MessageId,
      references: message.references ?? "",
      subject: message.subject,
      fromName: message.from.name,
      fromEmail: message.from.email,
      receivedAt: message.internalDate.toISOString(),
      link: this.link(message),
      alreadyAnswered: await this.alreadyAnswered(message),
      otherRequests: extraction.otherRequests,
      unreadAttachments: unread,
    };
    // Sorted by charge date, so each receipt keeps its number (and file name) when a later run reads
    // Ivana's list in another order.
    const ordered = [...extraction.expenses].sort((a, b) => (a.date || "9999").localeCompare(b.date || "9999") || a.vendor.localeCompare(b.vendor) || (a.amount ?? 0) - (b.amount ?? 0));
    run.lines = ordered.map((e, i) => {
      const v = this.vendorFor(e);
      return { ...e, n: i + 1, vendorId: v.id, vendorName: v.name, status: "pending", include: false, source: null, receipt: null, files: [], note: "" };
    });
    step(`Found "${message.subject}" from ${message.from.email}: ${run.lines.length} receipt${run.lines.length === 1 ? "" : "s"} missing for ${run.period}.`);
    if (run.request.alreadyAnswered) step("You already replied to this email. The draft is made anyway; check that it is still needed.", "warn");
    if (unread.length) step(`Not read (check them yourself): ${unread.join(", ")}.`, "warn");
    if (extraction.otherRequests) step(`She also asks: ${extraction.otherRequests}`, "warn");

    // Files you added yourself to an earlier run for the same email stay: those lines are not searched again.
    const previous = this.d.runs.previousFor(message.id, run.id);
    for (const line of run.lines) {
      const mine = previous?.lines.find((p) => p.source?.kind === "manual" && lineKey(p) === lineKey(line));
      if (mine && mine.files.every((f) => fs.existsSync(f.path))) Object.assign(line, { status: mine.status, include: mine.include, source: mine.source, files: mine.files, note: mine.note });
    }
    const extras = (previous?.extras ?? []).filter((f) => fs.existsSync(f.path));
    if (extras.length) run.extras = extras;
    const used = new Set<string>();
    const cache = new Map<string, ParsedMessage>();
    for (const line of run.lines) {
      if (line.status === "found_manual") {
        step(`${line.n}. ${line.vendor}: ${describe(line)}`);
        continue;
      }
      try {
        await this.findInGmail(run, line, used, cache);
      } catch (err) {
        line.status = "error";
        line.note = `Gmail search failed: ${msg(err)}`;
      }
      const vendor = this.vendors.find((v) => v.id === line.vendorId);
      if ((line.status === "not_found" || line.status === "error") && vendor?.portal) {
        if (!this.d.portals) line.note = `${line.note} The ${PORTALS[vendor.portal].name} fallback is off.`.trim();
        else {
          step(`${line.vendor}: not in Gmail, looking on ${PORTALS[vendor.portal].name}.`);
          await this.findOnPortal(run, line, vendor.portal).catch((err) => {
            line.status = "error";
            line.note = `${PORTALS[vendor.portal!].name}: ${msg(err)}`;
          });
        }
      }
      if (line.status === "not_found" && this.d.photos && this.x.photos.enabled && this.photoVendor(line)) {
        if (!line.date) line.note = `${line.note} No charge date, so your photos were not searched.`.trim();
        else await this.findInPhotos(run, line, "narrow").catch((err) => (line.note = `${line.note} Photos: ${msg(err)}`.trim()));
      }
      step(`${line.n}. ${line.vendor}: ${describe(line)}`, line.status.startsWith("found_") ? "info" : "warn");
    }
    const askWide = run.lines.filter((l) => l.photoSearch === "narrow" && l.status === "not_found").length;
    if (askWide) {
      step(
        `${askWide} receipt${askWide === 1 ? " is" : "s are"} not in your photos from ${this.x.photos.daysBefore} day before to ${this.x.photos.daysAfter} days after the charge. To also search photos up to ${this.x.photos.wideDaysAfter} days after, allow it on the dashboard or run: npm run expenses -- photos-wide`,
        "warn",
      );
    }

    if (previous) {
      const removed = removeStale([...previous.lines.flatMap((l) => l.files), ...(previous.extras ?? [])], [...run.lines.flatMap((l) => l.files), ...(run.extras ?? [])]);
      if (removed.length) step(`Removed ${removed.length} file${removed.length === 1 ? "" : "s"} an earlier run saved that no longer match.`);
    }
    run.folders = [...new Set(run.lines.flatMap((l) => l.files.map((f) => path.dirname(f.path))))].sort();
    if (run.folders.length) step(`Receipts filed in: ${run.folders.map((f) => path.relative(this.x.receiptsDir, f) || f).join(", ")}.`);
    await this.writeDraft(run, previous, step);

    const good = attachedLines(run);
    const review = run.lines.filter((l) => l.status === "needs_review").length;
    const missing = run.lines.length - good.length - review;
    run.status = good.length === run.lines.length ? "completed" : "completed_with_gaps";
    run.summary =
      `${monthName(run.period)}: ${good.length} of ${run.lines.length} receipts attached` +
      (run.draft ? `; the reply to ${this.x.accountant.name} is saved as a Gmail draft.` : "; no draft saved.") +
      (review ? ` ${review} to review.` : "") +
      (missing > 0 ? ` ${missing} still missing.` : "");
    step(run.summary, run.status === "completed" ? "info" : "warn");
  }

  private link(m: ParsedMessage): string {
    try {
      return gmailLink({ account: this.account, threadId: m.threadId, messageId: m.id, rfc822MessageId: m.rfc822MessageId, threadIdIsMessageId: m.threadId === m.id });
    } catch {
      return "";
    }
  }

  /**
   * Whether a receipt can be a photo: not for the known online services (subscriptions, Amazon),
   * whose receipts are emails or downloads, so your photos are never shown to Claude for those.
   */
  private photoVendor(line: ExpenseLine): boolean {
    return !this.vendors.some((v) => v.id === line.vendorId);
  }

  /** The month folder of a receipt: the month of its charge, or the month her email asks about. */
  private folderFor(run: ExpenseRun, line: ExpenseLine): string {
    const month = /^\d{4}-\d{2}-\d{2}$/.test(line.date) ? line.date.slice(0, 7) : run.period;
    return monthFolder(this.x.receiptsDir, month, this.x.monthFolder);
  }

  private vendorFor(e: Expense): VendorProfile {
    return resolveVendor(`${e.vendor} ${e.description}`, this.vendors) ?? adHocVendor(e.vendor);
  }

  private async findRequest(step: (text: string, level?: RunStep["level"]) => void) {
    const since = Math.floor((this.now().getTime() - this.x.requestLookbackDays * 86_400_000) / 1000);
    const from = this.x.accountant.emails.map((e) => `from:${e}`).join(" ");
    const { ids } = await this.d.mailbox.listIds(`{${from}} after:${since} -in:drafts -in:chats`, 1);
    const messages: ParsedMessage[] = [];
    for (const id of ids.slice(0, MAX_REQUEST_CANDIDATES)) messages.push(await this.d.mailbox.message(id));
    messages.sort((a, b) => b.internalDate.getTime() - a.internalDate.getTime());
    const ordered = [...messages.filter(looksLikeRequest), ...messages.filter((m) => !looksLikeRequest(m)).slice(0, 2)].slice(0, MAX_EXTRACT_CALLS);
    for (const m of ordered) {
      const files: ExtractInput["files"] = [];
      for (const ref of m.attachments) {
        if (!readableAttachment(ref)) continue;
        try {
          files.push({ ref, data: await this.d.mailbox.attachment(m.id, ref) });
        } catch (err) {
          step(`Could not download ${ref.filename}: ${msg(err)}`, "warn");
        }
      }
      const { result, model, unread } = await this.d.brain.extract({
        ownerName: this.d.cfg.owner.name,
        company: this.x.company,
        accountantName: this.x.accountant.name,
        now: this.now(),
        tz: this.d.cfg.tz,
        message: m,
        files,
      });
      const extraction = finalizeExtraction(result, { messageDate: m.internalDate, tz: this.d.cfg.tz, model });
      if (extraction.isReceiptRequest) return { message: m, extraction, unread };
      step(`"${m.subject}" (${m.internalDate.toISOString().slice(0, 10)}) does not ask for receipts; looking at the one before.`);
    }
    return null;
  }

  private async alreadyAnswered(m: ParsedMessage): Promise<boolean> {
    const owner = new Set(this.d.cfg.owner.emails.map((e) => e.toLowerCase()));
    const accountant = new Set(this.x.accountant.emails);
    try {
      const meta = await this.d.mailbox.threadMeta(m.threadId);
      return meta.some(
        (x) =>
          x.internalDate.getTime() > m.internalDate.getTime() &&
          !x.labelIds.includes("DRAFT") &&
          (x.labelIds.includes("SENT") || owner.has(x.fromEmail.toLowerCase())) &&
          x.recipients.some((r) => accountant.has(r.toLowerCase())),
      );
    } catch {
      return false;
    }
  }

  private async findInGmail(run: ExpenseRun, line: ExpenseLine, used: Set<string>, cache: Map<string, ParsedMessage>): Promise<void> {
    const vendor = this.vendors.find((v) => v.id === line.vendorId) ?? adHocVendor(line.vendor);
    const window = searchWindow(line, run.period, this.x.searchWindowDays, this.d.cfg.tz);
    const ids: string[] = [];
    for (const q of receiptQueries(vendor, window, this.x.accountant.emails, this.d.cfg.owner.emails)) {
      const r = await this.d.mailbox.listIds(q, 1, true);
      for (const id of r.ids.slice(0, MAX_IDS_PER_QUERY)) if (!ids.includes(id)) ids.push(id);
    }
    const candidates: Candidate[] = [];
    for (const id of ids) {
      if (used.has(id)) continue;
      let m = cache.get(id);
      if (!m) {
        m = await this.d.mailbox.message(id);
        cache.set(id, m);
      }
      candidates.push({ message: m, score: scoreCandidate(line, vendor, m, this.d.cfg.tz, run.period) });
    }
    const best = candidates.filter((c) => c.score >= MIN_SCORE).sort((a, b) => b.score - a.score || b.message.internalDate.getTime() - a.message.internalDate.getTime()).slice(0, MAX_CANDIDATES);
    if (!best.length) {
      line.status = "not_found";
      line.note = ids.length ? "Gmail has mail from this vendor, but none looks like this receipt." : "No receipt email in Gmail.";
      return;
    }
    const raw = await this.d.brain.choose(line, vendor.name, best);
    const choice = finalizeChoice(raw, best);
    if (!choice) {
      line.status = "not_found";
      line.note = raw.reason || "None of the emails found is this receipt.";
      return;
    }
    const m = best.find((c) => c.message.id === choice.candidateId)!.message;
    const files = [];
    const notes: string[] = [];
    const folder = this.folderFor(run, line);
    for (const name of choice.attachments) {
      const ref = m.attachments.find((a) => a.filename === name);
      if (!ref) continue;
      const data = await this.d.mailbox.attachment(m.id, ref);
      const kind = isPdf(data) ? "pdf" : isImage(data);
      if (!kind) {
        notes.push(`${name} is not a PDF or a picture, so it was left out.`);
        continue;
      }
      files.push(saveReceipt(folder, receiptFileName(line, run.period, `.${kind}`, name, files.length), data));
    }
    if (!files.length) {
      // The email itself is the receipt (or its attachment was unusable): file it as a PDF.
      const html = emailAsHtml(m, this.d.cfg.tz);
      if (this.d.renderer) files.push(saveReceipt(folder, receiptFileName(line, run.period, ".pdf", "email", 0), await this.d.renderer.htmlToPdf(html)));
      else files.push(saveReceipt(folder, receiptFileName(line, run.period, ".html", "email", 0), Buffer.from(html, "utf8")));
    }
    used.add(m.id);
    line.files = files;
    line.receipt = { amount: choice.receiptAmount, currency: choice.receiptCurrency, date: choice.receiptDate, invoiceNumber: choice.invoiceNumber };
    line.source = { kind: "gmail", messageId: m.id, subject: m.subject, from: m.from.email, date: m.internalDate.toISOString(), link: this.link(m) };
    const review = reviewReason(line, line.receipt, choice.confidence);
    line.status = review ? "needs_review" : "found_gmail";
    line.include = !review;
    line.note = [review || choice.reason, ...notes].filter(Boolean).join(" ");
  }

  private async findOnPortal(run: ExpenseRun, line: ExpenseLine, portal: keyof typeof PORTALS): Promise<void> {
    const r = await this.d.portals!.fetch({
      runId: run.id,
      portal,
      expense: line,
      vendorName: line.vendorName,
      company: this.x.company,
      period: run.period,
      stagingDir: path.join(this.d.stagingRoot, run.id),
    });
    const name = PORTALS[portal].name;
    if (r.status === "login_required") {
      line.status = "login_required";
      line.note = `${name} needs you to sign in again. ${r.note} On this Mac run: npm run expenses -- login ${portal}`.replace(/\s+/g, " ");
      return;
    }
    if (r.status !== "found" || !r.files.length) {
      line.status = r.status === "error" ? "error" : "not_found";
      line.note = `${line.note} ${name}: ${r.note || "not found"}`.trim();
      return;
    }
    const folder = this.folderFor(run, line);
    line.files = r.files.map((f, i) => {
      const data = fs.readFileSync(f.path);
      const ext = isPdf(data) ? ".pdf" : `.${isImage(data) ?? "bin"}`;
      return saveReceipt(folder, receiptFileName(line, run.period, ext, f.filename, i), data);
    });
    line.receipt = { amount: r.amount, currency: r.currency, date: r.invoiceDate, invoiceNumber: r.invoiceNumber };
    line.source = { kind: "portal", portal, url: r.url };
    const review = reviewReason(line, line.receipt, "medium");
    line.status = review ? "needs_review" : "found_portal";
    line.include = !review;
    line.note = review || r.note;
  }

  /**
   * Looks for a photo of the receipt in the Photos library. "narrow" is the automatic first search
   * (around the charge date); "wide" reaches further after it and runs only when you allow it.
   * Each photo is shown to Claude at most once per run, shrunk, and only receipts are kept.
   */
  private async findInPhotos(run: ExpenseRun, line: ExpenseLine, mode: "narrow" | "wide"): Promise<void> {
    const p = this.x.photos;
    const w = photoWindow(line.date, p.daysBefore, mode === "narrow" ? p.daysAfter : p.wideDaysAfter, this.d.cfg.tz);
    const checked = new Set(run.photosChecked ?? []);
    const inWindow = await this.d.photos!.list(w.from, w.to);
    let refs = inWindow.filter((r) => !checked.has(r.id));
    // Receipts already read in this run (for another expense) that were taken in this window.
    const ids = new Set(inWindow.map((r) => r.id));
    const known: PhotoReceipt[] = (run.photoReadings ?? [])
      .filter((r) => ids.has(r.id))
      .map((r) => ({ ref: { id: r.id, filename: r.filename, date: new Date(r.date) }, path: "", merchant: r.merchant, date: r.receiptDate, total: r.total, currency: r.currency }));
    const span = `${localDay(w.from, this.d.cfg.tz)} to ${localDay(w.to, this.d.cfg.tz)}`;
    let capped = "";
    if (refs.length > p.maxPerSearch) {
      // The photos nearest the charge date come first.
      const target = w.from.getTime() + p.daysBefore * 86_400_000;
      refs = [...refs].sort((a, b) => Math.abs(a.date.getTime() - target) - Math.abs(b.date.getTime() - target)).slice(0, p.maxPerSearch);
      capped = ` Only the ${p.maxPerSearch} photos nearest the date were checked.`;
    }
    const used = new Set(run.lines.flatMap((l) => (l.source?.kind === "photo" && l.source.id ? [l.source.id] : [])));
    let receipts: PhotoReceipt[] = [];
    if (refs.length) {
      const exported = await this.d.photos!.export(refs, path.join(this.d.stagingRoot, run.id, "photos", `${line.n}-${mode}`), p.maxPixels);
      run.photosChecked = [...checked, ...refs.map((r) => r.id)];
      receipts = await this.d.brain.readPhotos(exported);
      run.photoReadings = [
        ...(run.photoReadings ?? []),
        ...receipts.map((r) => ({ id: r.ref.id, filename: r.ref.filename, date: r.ref.date.toISOString(), merchant: r.merchant, receiptDate: r.date, total: r.total, currency: r.currency })),
      ];
    }
    const match = matchPhoto(line, [...receipts, ...known], used);
    if (!match) {
      line.photoSearch = mode;
      line.note = `${line.note} Not in your photos from ${span}.${capped}${mode === "narrow" ? " A wider search needs your OK." : ""}`.trim();
      return;
    }
    const r = match.receipt;
    if (!r.path) {
      // Read earlier for another expense: export just this photo again; Claude does not see it twice.
      const [again] = await this.d.photos!.export([r.ref], path.join(this.d.stagingRoot, run.id, "photos", `${line.n}-${mode}-again`), p.maxPixels);
      if (!again) throw new Error(`Could not export ${r.ref.filename} from Photos`);
      r.path = again.path;
    }
    line.files = [saveReceipt(this.folderFor(run, line), receiptFileName(line, run.period, ".jpg", r.ref.filename || "photo", 0), fs.readFileSync(r.path))];
    line.receipt = { amount: r.total, currency: r.currency, date: r.date, invoiceNumber: "" };
    line.source = { kind: "photo", id: r.ref.id, filename: r.ref.filename, date: r.ref.date.toISOString() };
    line.status = match.sure ? "found_photo" : "needs_review";
    line.include = match.sure;
    line.note = match.reason;
    line.photoSearch = mode;
  }

  /**
   * Files you add yourself to an expense (a receipt from your Downloads, a scan): saved in its month
   * folder, put into the draft, and kept by later runs for the same email.
   */
  async addFiles(run: ExpenseRun, n: number, files: string[]): Promise<ExpenseRun> {
    const line = run.lines.find((l) => l.n === n);
    if (!line) throw new Error(`No line ${n} in this run. See the numbers with: npm run expenses -- lines`);
    if (!files.length) throw new Error("Name at least one file to add");
    this.attachFiles(run, line, files);
    return this.redraft(run);
  }

  /**
   * Your files without numbers: Claude reads seller, date and total on each, and each file goes to
   * the missing expense with the same total. What fits nothing, or fits two equally, is reported.
   */
  async addFilesAuto(run: ExpenseRun, files: string[]): Promise<{ run: ExpenseRun; added: { n: number; vendor: string; files: string[] }[]; skipped: { file: string; why: string }[] }> {
    const skipped: { file: string; why: string }[] = [];
    const readable = files.filter((f) => (readableFile(f) ? true : (skipped.push({ file: path.basename(f), why: "not a PDF or a picture" }), false)));
    const docs = readable.length ? await this.d.brain.readDocuments(readable) : [];
    const { assigned, unassigned } = assignDocuments(run.lines, docs);
    for (const u of unassigned) skipped.push({ file: u.doc.name, why: u.why });
    const added: { n: number; vendor: string; files: string[] }[] = [];
    for (const [n, list] of assigned) {
      const line = run.lines.find((l) => l.n === n)!;
      this.attachFiles(run, line, list.map((d) => d.path));
      added.push({ n, vendor: line.vendor, files: list.map((d) => d.name) });
    }
    if (added.length) await this.redraft(run);
    else this.save(run);
    return { run, added, skipped };
  }

  /**
   * Files you send along for context, not tied to an expense on her list (an order's second invoice,
   * a credit note): saved in the month folder of her email, attached and listed in the draft, and
   * kept by later runs for the same email.
   */
  async addExtras(run: ExpenseRun, files: string[]): Promise<ExpenseRun> {
    if (!run.request) throw new Error("This run found no email to answer");
    if (!files.length) throw new Error("Name at least one file to attach");
    const folder = monthFolder(this.x.receiptsDir, run.period, this.x.monthFolder);
    const saved = files.map((file) => {
      const f = readableFile(file);
      if (!f) throw new Error(`${path.basename(file)} is not a PDF or a picture, or does not exist`);
      return saveReceipt(folder, safeName(`00 Dodatno - ${path.basename(file)}`), f.data);
    });
    run.extras = [...(run.extras ?? []).filter((e) => !saved.some((s) => s.path === e.path)), ...saved];
    run.steps.push({ at: this.now().toISOString(), level: "info", text: `Attached for context: ${saved.map((s) => s.filename).join(", ")}.` });
    return this.redraft(run);
  }

  private attachFiles(run: ExpenseRun, line: ExpenseLine, files: string[]): void {
    const saved = files.map((file, i) => {
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`No such file: ${file}`);
      const data = fs.readFileSync(file);
      const kind = isPdf(data) ? "pdf" : isImage(data);
      if (!kind) throw new Error(`${path.basename(file)} is not a PDF or a picture`);
      return { data, name: path.basename(file), ext: `.${kind}`, i };
    });
    const folder = this.folderFor(run, line);
    line.files = saved.map((f) => saveReceipt(folder, receiptFileName(line, run.period, f.ext, f.name, f.i), f.data));
    line.source = { kind: "manual", files: saved.map((f) => f.name) };
    line.status = "found_manual";
    line.include = true;
    line.note = `Added by you: ${saved.map((f) => f.name).join(", ")}.`;
    run.steps.push({ at: this.now().toISOString(), level: "info", text: `${line.n}. ${line.vendor}: ${line.note}` });
    run.folders = [...new Set(run.lines.flatMap((l) => l.files.map((f) => path.dirname(f.path))))].sort();
  }

  /**
   * The wider photo search you allowed: for each receipt the first search did not find, photos up
   * to wideDaysAfter days after the charge. A found receipt goes straight into the saved draft.
   */
  async widePhotoSearch(run: ExpenseRun): Promise<ExpenseRun> {
    if (!this.d.photos || !this.x.photos.enabled) throw new Error("The photo search is off: set expenses.photos.enabled to true in config.json");
    const step = (text: string, level: RunStep["level"] = "info") => {
      run.steps.push({ at: this.now().toISOString(), level, text });
      this.save(run);
    };
    const lines = run.lines.filter((l) => l.photoSearch === "narrow" && l.status === "not_found" && l.date && this.photoVendor(l));
    if (!lines.length) throw new Error("No receipt in this run is waiting for a wider photo search");
    step(`You allowed a photo search up to ${this.x.photos.wideDaysAfter} days after the charge for ${lines.length} receipt${lines.length === 1 ? "" : "s"}.`);
    try {
      for (const line of lines) {
        await this.findInPhotos(run, line, "wide").catch((err) => (line.note = `${line.note} Photos: ${msg(err)}`.trim()));
        step(`${line.n}. ${line.vendor}: ${describe(line)}`, line.status.startsWith("found_") ? "info" : "warn");
      }
      if (lines.some((l) => l.files.length)) {
        run.folders = [...new Set(run.lines.flatMap((l) => l.files.map((f) => path.dirname(f.path))))].sort();
        await this.writeDraft(run, null, step);
        const attached = attachedLines(run).length;
        run.summary = `${monthName(run.period)}: ${attached} of ${run.lines.length} receipts attached${run.draft ? `; the reply to ${this.x.accountant.name} is saved as a Gmail draft.` : "; no draft saved."}`;
        run.status = attached === run.lines.length ? "completed" : "completed_with_gaps";
      }
    } finally {
      fs.rmSync(path.join(this.d.stagingRoot, run.id), { recursive: true, force: true });
      this.save(run);
    }
    return run;
  }

  /**
   * Saves the reply to Ivana as a draft in her thread, with the included receipts attached. A run
   * for the same email of hers rewrites the draft it saved before instead of adding a second one.
   */
  private async writeDraft(run: ExpenseRun, previous: ExpenseRun | null, step: (text: string, level?: RunStep["level"]) => void): Promise<void> {
    const req = run.request;
    if (!req) return;
    const maxBytes = this.x.maxAttachmentMB * 1_000_000;
    let bytes = 0;
    const attachments: { filename: string; mimeType: string; content: Buffer }[] = [];
    const leftOut: string[] = [];
    const attachedLines: ExpenseLine[] = [];
    for (const line of run.lines) {
      if (!line.include || !line.files.length) continue;
      let any = false;
      for (const f of line.files) {
        if (!fs.existsSync(f.path)) {
          leftOut.push(f.filename);
          continue;
        }
        const content = fs.readFileSync(f.path);
        if (bytes + content.length > maxBytes) {
          leftOut.push(f.filename);
          continue;
        }
        bytes += content.length;
        attachments.push({ filename: f.filename, mimeType: mimeTypeFor(f.filename), content });
        any = true;
      }
      if (any) attachedLines.push(line);
    }
    const extrasAttached: string[] = [];
    for (const f of run.extras ?? []) {
      if (!fs.existsSync(f.path)) {
        leftOut.push(f.filename);
        continue;
      }
      const content = fs.readFileSync(f.path);
      if (bytes + content.length > maxBytes) {
        leftOut.push(f.filename);
        continue;
      }
      bytes += content.length;
      attachments.push({ filename: f.filename, mimeType: mimeTypeFor(f.filename), content });
      extrasAttached.push(f.filename);
    }
    const existing = run.draft?.id || previous?.draft?.id || "";
    const draftThere = existing ? await this.d.mailbox.draftExists(existing) : false;
    if (!attachments.length && !draftThere) {
      run.draft = null;
      run.draftOutdated = false;
      step("No receipt to attach, so no draft was saved.", "warn");
      return;
    }
    if (leftOut.length) step(`Left out of the draft (over ${this.x.maxAttachmentMB} MB or missing): ${leftOut.join(", ")}. They are in the folder.`, "warn");
    const text = draftBody({
      greeting: this.x.accountant.greeting,
      period: run.period,
      attached: attachedLines,
      missing: run.lines.filter((l) => !attachedLines.includes(l)),
      signOff: this.d.cfg.signOffs.hr,
      extras: extrasAttached,
    });
    const raw = buildMime({
      from: { name: this.d.cfg.owner.name, email: this.account },
      to: [{ name: req.fromName, email: req.fromEmail }],
      subject: replySubject(req.subject),
      inReplyTo: req.rfc822MessageId,
      references: req.references,
      text,
      attachments,
      date: this.now(),
    });
    let saved: { id: string; messageId: string };
    if (draftThere) {
      // A draft saved earlier always follows your latest choice, even when nothing is left to attach.
      saved = await this.d.mailbox.updateDraft(existing, raw, req.threadId);
      step(`Updated the draft reply to ${this.x.accountant.name} (${attachments.length} attachment${attachments.length === 1 ? "" : "s"}).`);
    } else {
      saved = await this.d.mailbox.createDraft(raw, req.threadId);
      step(`Saved a draft reply to ${this.x.accountant.name} in Gmail (${attachments.length} attachment${attachments.length === 1 ? "" : "s"}). Review it and send it from Gmail.`);
    }
    run.draft = { id: saved.id, messageId: saved.messageId, updatedAt: this.now().toISOString(), attached: attachments.map((a) => a.filename), leftOut, bytes };
    run.draftOutdated = false;
  }

  /** Puts a found receipt in or out of the draft. "Update draft" then rewrites it. */
  setInclude(run: ExpenseRun, n: number, include: boolean): ExpenseRun {
    const line = run.lines.find((l) => l.n === n);
    if (!line) throw new Error(`No line ${n} in this run`);
    if (include && !line.files.length) throw new Error("This line has no receipt file to include");
    if (line.include !== include) {
      line.include = include;
      run.draftOutdated = true;
      run.steps.push({ at: this.now().toISOString(), level: "info", text: `${line.n}. ${line.vendor}: ${include ? "included in" : "left out of"} the draft by you.` });
      this.save(run);
    }
    return run;
  }

  async redraft(run: ExpenseRun): Promise<ExpenseRun> {
    if (!run.request) throw new Error("This run found no email to answer");
    const step = (text: string, level: RunStep["level"] = "info") => {
      run.steps.push({ at: this.now().toISOString(), level, text });
      this.save(run);
    };
    await this.writeDraft(run, null, step);
    const attached = attachedLines(run).length;
    run.summary = `${monthName(run.period)}: ${attached} of ${run.lines.length} receipts attached${run.draft ? `; the reply to ${this.x.accountant.name} is saved as a Gmail draft.` : "; no draft saved."}`;
    run.status = attached === run.lines.length ? "completed" : "completed_with_gaps";
    this.save(run);
    return run;
  }
}

/** Expenses with at least one receipt file in the saved draft (one expense can have two files). */
export function attachedLines(run: ExpenseRun): ExpenseLine[] {
  const names = new Set(run.draft?.attached ?? []);
  return run.lines.filter((l) => l.files.some((f) => names.has(f.filename)));
}

function describe(line: ExpenseLine): string {
  switch (line.status) {
    case "found_gmail":
      return `receipt found in Gmail (${line.files.length} file${line.files.length === 1 ? "" : "s"}).`;
    case "found_manual":
      return line.note;
    case "found_photo":
      return `receipt photo found in Photos (${line.source?.kind === "photo" ? line.source.filename : "photo"}).`;
    case "found_portal":
      return `receipt downloaded from ${line.source?.kind === "portal" ? PORTALS[line.source.portal].name : "the portal"}.`;
    case "needs_review":
      return `possible receipt, needs your review: ${line.note}`;
    case "login_required":
      return line.note;
    default:
      return `not found. ${line.note}`.trim();
  }
}

/** The same expense in two runs of the same email: same vendor wording, date and amount. */
function lineKey(l: Pick<ExpenseLine, "vendor" | "date" | "amount" | "currency">): string {
  return `${l.vendor.toLowerCase()}|${l.date}|${l.amount ?? ""}|${l.currency}`;
}

function localDay(d: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, day: "numeric", month: "short" }).format(d);
}

const MONTHS_EN = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export function monthName(period: string): string {
  const [y, m] = period.split("-").map(Number) as [number, number];
  return MONTHS_EN[m - 1] ? `${MONTHS_EN[m - 1]} ${y}` : period;
}
