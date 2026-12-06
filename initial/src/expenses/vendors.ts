import type { PortalId, VendorConfig } from "./config.js";

export interface VendorProfile {
  id: string;
  name: string;
  // Lowercase text that identifies the vendor in Ivana's list or a bank statement line.
  aliases: string[];
  // Domains ("@notion.so") or addresses its receipts are sent from.
  senders: string[];
  // Words its receipts contain; searched together with receipt words.
  keywords: string[];
  // Where to look when Gmail has nothing.
  portal?: PortalId;
}

/**
 * The subscriptions and shops that recur every month. Sender domains are a starting point for the
 * Gmail search, not a filter: receipts are also found by name, so a vendor that changes its
 * sending domain is still found. Extend or override them under `expenses.vendors` in config.json.
 */
export const DEFAULT_VENDORS: VendorProfile[] = [
  { id: "granola", name: "Granola", aliases: ["granola"], senders: ["@granola.ai", "@granola.so"], keywords: ["Granola"] },
  { id: "wispr-flow", name: "Wispr Flow", aliases: ["wispr", "wisprflow", "wispr flow"], senders: ["@wisprflow.ai", "@wispr.ai"], keywords: ["Wispr"] },
  { id: "notion", name: "Notion", aliases: ["notion"], senders: ["@notion.so", "@makenotion.com", "@mail.notion.so"], keywords: ["Notion"] },
  { id: "claude", name: "Claude (Anthropic)", aliases: ["claude", "anthropic"], senders: ["@anthropic.com", "@mail.anthropic.com"], keywords: ["Anthropic", "Claude"], portal: "claude" },
  { id: "openai", name: "OpenAI", aliases: ["openai", "open ai", "chatgpt", "chat gpt"], senders: ["@openai.com", "@tm.openai.com", "@email.openai.com"], keywords: ["OpenAI", "ChatGPT"], portal: "openai" },
  { id: "superhuman", name: "Superhuman", aliases: ["superhuman"], senders: ["@superhuman.com", "@mail.superhuman.com"], keywords: ["Superhuman"] },
  { id: "amazon", name: "Amazon", aliases: ["amazon", "amzn"], senders: ["@amazon.de", "@amazon.com", "@amazon.eu"], keywords: ["Amazon"], portal: "amazon" },
];

/** Built-in vendors with the ones from config added; a config entry with a built-in id replaces it. */
export function vendorList(extra: VendorConfig[]): VendorProfile[] {
  const byId = new Map(DEFAULT_VENDORS.map((v) => [v.id, v] as const));
  for (const v of extra) {
    byId.set(v.id, {
      id: v.id,
      name: v.name,
      aliases: v.aliases.length ? v.aliases : [v.name.toLowerCase()],
      senders: v.senders,
      keywords: v.keywords.length ? v.keywords : [v.name],
      portal: v.portal,
    });
  }
  return [...byId.values()];
}

function words(s: string): string {
  return ` ${s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim()} `;
}

/** The known vendor a line of Ivana's list names, or null. The longest alias that matches wins. */
export function resolveVendor(text: string, vendors: VendorProfile[]): VendorProfile | null {
  const hay = words(text);
  const compact = hay.replace(/ /g, "");
  let best: { v: VendorProfile; len: number } | null = null;
  for (const v of vendors) {
    for (const alias of v.aliases) {
      const a = words(alias);
      // Whole words ("amzn mktp" names Amazon), or glued together as on statements ("WISPRFLOW.AI").
      const hit = hay.includes(a) || (a.trim().length >= 5 && compact.includes(a.replace(/ /g, "")));
      if (hit && (!best || a.length > best.len)) best = { v, len: a.length };
    }
  }
  return best?.v ?? null;
}

/** A profile for a vendor that is not in the list: found by its name only, never on a portal. */
export function adHocVendor(name: string): VendorProfile {
  const clean = name.replace(/\s+/g, " ").trim().slice(0, 60) || "Unknown vendor";
  const id = `other-${clean.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "vendor"}`;
  const words = distinctiveWords(clean);
  return { id, name: clean, aliases: words.length ? words : [clean.toLowerCase()], senders: [], keywords: words.length ? words : [clean] };
}

// Words on bank statements that never name the merchant: legal forms, web suffixes, payment
// processors, plan words. "Sp Tesmart Gmbh" is searched as "tesmart", "Superhuman Mail" as "superhuman".
const NOISE = new Set(
  "gmbh mbh ag kg sa sas sarl srl spa bv nv ltd limited inc llc llp plc co corp company doo dd oy ab as aps the and und of la le les des de du el com net org io ai app www http https mail email sp sq pp paypal stripe paddle subscription subscr sub subs monthly annual plan payment purchase order online store shop services service eu uk us ch hr at".split(" "),
);
const COUNTRY_SUFFIX = /(de|ch|at|uk|us|eu|hr|fr|nl|ie|it|es)$/;

/**
 * The words of a statement line that can find the merchant's emails: lowercase, at least three
 * letters, without legal forms and other noise. A country code glued to the end ("WEWORKDE") is
 * also tried without it ("wework").
 */
export function distinctiveWords(name: string): string[] {
  const out: string[] = [];
  const tokens = name.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z0-9]+/);
  for (const t of tokens) {
    if (t.length < 3 || NOISE.has(t) || /^\d+$/.test(t)) continue;
    if (!out.includes(t)) out.push(t);
    const bare = t.replace(COUNTRY_SUFFIX, "");
    if (t.length >= 7 && bare !== t && bare.length >= 4 && !out.includes(bare)) out.push(bare);
  }
  return out.slice(0, 4);
}
