# inbox-triage: phase 1

Reads new Gmail from the people in your two private matters, triages each message with Claude, files it into your Obsidian vault, and shows a dashboard with a suggested reply you can edit. It runs on the Mac mini.

**Phase 1 sends nothing.** Gmail access is read-only. To answer, copy the reply from the dashboard and send it from Gmail or Superhuman. The item closes on its own once your sent reply to the sender (or to your lawyer, for court mail) shows up in Gmail. A draft you are still writing, or a forward to someone else, does not close it.

| Phase | Adds |
|---|---|
| 1 (this) | Gmail read-only, triage, Obsidian notes and attachments, dashboard, setup checks |
| 2 | Send reply and acknowledgement from the dashboard, five-second Undo, double confirmation for the court and the other side, mark read and archive in Gmail |
| 3 | WhatsApp reading through a linked device (one-to-one chats plus the data center and Hydra zone groups) |
| 4 | WhatsApp sending |

## What happens to a message

1. Every minute the service asks Gmail for new mail from the senders listed in `config.json`. The first start looks back `initialLookbackDays` (3 days); mail dated before that is never picked up. After that, each check looks back a week, so mail that reaches the inbox late (rescued from spam, restored from trash) is still found. It searches all mail, so messages Superhuman auto-archived are found too. Your own mail and Superhuman's reminder emails are ignored.
2. Rules in the config decide the matter, the sender's role (your lawyer, the court, the other side, bank, advisor) and whether replies need review. Gmail's own sender check (DMARC, DKIM, SPF) is read too: mail that fails it is marked **Unverified sender**, because the From address may be forged.
3. Claude (`claude-opus-5-5`) reads the message, any text it quotes or forwards (for example a court decision your lawyer forwarded), and up to six earlier messages in its thread. It returns:
   - a title, a summary, the urgency and the reason for it, the task, the due date and a reply-by time;
   - a suggested reply in the sender's language (English, Croatian or Swedish), ending with your sign-off;
   - a short acknowledgement.
4. Fixed rules then apply on top of what Claude returned:
   - Senders marked `alwaysUrgent` are raised to urgent.
   - The court and the other side's lawyers get no acknowledgement.
   - Mail from the court or the other side is always answered through your own lawyer: the draft is written to her, whether you are in To or only in cc.
   - An unverified sender gets no acknowledgement and is never raised to urgent.
   - Facts only you know are left as `[brackets]`.
5. The message is filed in the vault. Quoted or forwarded text sits folded under the new part. Attachments are saved in the matter's `attachments/` folder, except files over your Obsidian Sync limit, which stay in `data/large-attachments/` and are linked from the note. An attachment that fails to download is listed as "not saved yet" and retried on later checks.
6. The dashboard lists open items, urgent first.
   - A message that needs a reply shows as **Needs reply**. One that needs something done but no reply (for example, upload documents to a portal) shows as **Action needed**; press **Mark done** when it's finished.
   - Rate each urgent item's urgency: **Yes**, or the level it should have been. Your rating replaces Claude's in the queue and in the note.
   - The phase 1 measure is the share of rated urgent flags you agreed with; unrated items don't count. The target is 90% or more.

### The notes

There is one note per email thread in each matter, for example `Projects/Sweden legal matter/2026-10-23 Draft statement.md`. A new message in the same thread is added in date order. Times are in the Mac mini's time zone, and the dashboard shows them in that zone even from a laptop set to another one.

- **Moving and deleting.** You can rename or move a note in Obsidian; the app finds it again. If you delete one, the thread's next message starts a new note. The app writes only into a note that holds that thread, never into another file that now sits at the old path, and a deleted note's name is not given to a different thread.
- **The frontmatter describes what needs you.** `status`, `urgency`, `reply_by`, `due`, `review_required`, `from` and the `gmail` link come from the most urgent open message in the thread, or from the latest one when nothing is open. So a court letter that still needs an answer stays on top of a later "fyi" from your lawyer. `subject` follows the newest message.
- **If the vault can't be written** (Obsidian Sync busy, disk full), the change is kept and the note is updated on the next check. The dashboard says so when it happens.

The app changes only three things in a note:
- these frontmatter keys: `source`, `project`, `subject`, `gmail`, `from`, `status`, `urgency`, `reply_by`, `due`, `review_required`, `updated`;
- the message sections it adds;
- its own task lines, which end in `^it-<message id>`. It ticks one when that message is answered or marked done, and unticks it when you put the message back in the queue; a task you tick yourself stays ticked.

Text and frontmatter keys you add yourself are left alone, so editing a note on your phone never conflicts with the service. Tasks use the Tasks plugin's `📅` due date and work as plain checkboxes without it.

## Set up on the Mac mini

You need macOS, Node.js 22.13 or later (`brew install node@22`), and the Obsidian app with vault B signed in to Obsidian Sync.

```sh
git clone https://github.com/alanduai/inbox-triage.git
cd inbox-triage/initial
npm ci && npm run build
npm run init          # creates config.json and the private data/ folder
```

### 1. Fill in `config.json`

- `owner.emails`: every address that is you.
- `vault.path`: the folder of vault B, the one that contains `.obsidian/`.
- `vault.syncEncryption`: in Obsidian, open **Settings → Sync** and check whether the remote vault uses end-to-end or standard encryption, then write `"end-to-end"` or `"standard"`. Everything syncs either way; the dashboard and `npm run doctor` show which one you have.
- `vault.maxSyncFileMB`: 200 for Obsidian Sync Plus, 5 for Standard.
- `projects`: the real addresses and domains for each matter, written as `name@firm.se` or `@firm.se` (a domain needs the `@`). An exact address beats a domain rule. A sender may appear in only one matter. A matter with court or other-side contacts must name your own lawyer in `counsel`. When you add a rule, mail that was skipped for having none is checked again.
  - Give the court and the other side's law firm `"reviewRequired": true`.
  - Give your lawyer, the court and your bank contact `"alwaysUrgent": true`.
  - Set `counsel` to your own lawyer in the Swedish matter, so drafts answering the court or the other side are addressed to her.
- `signOffs` are already set to "Best regards, Alan", "Lijep pozdrav, Alan" and "Med vänlig hälsning, Alan".

### 2. Let the app read Gmail

1. In [Google Cloud Console](https://console.cloud.google.com/), create a project and enable the **Gmail API**.
2. Under **OAuth consent screen**, choose **Internal**. Your address is on a Google Workspace domain, and an Internal app needs no Google review and keeps working. An External app left in "Testing" loses access every 7 days.
3. Under **Credentials**, create an **OAuth client ID** of type **Desktop app**. Download the JSON file and save it as `data/google-oauth-client.json`.
4. On the Mac mini itself, run `npm run auth` and sign in. The app asks for read-only Gmail access.

### 3. Give the app your Anthropic API key

```sh
security add-generic-password -a "$USER" -s inbox-triage-anthropic -w
```

The key stays in the login Keychain, and the service reads it from there.

### 4. Check the setup

```sh
npm run doctor
```

The check covers the following, and saves the report so the dashboard can show it:
- Node.js version, and whether the vault is writable;
- that the Obsidian Sync plugin is on, and the encryption setting you recorded;
- that Obsidian is running and starts at login;
- FileVault, and whether the Mac mini sleeps;
- the Gmail sign-in and the Claude API key;
- that the private data folder is not readable by others.

Fix anything marked ✗ first.

### 5. Try it, then run it in the background

```sh
npm run poll          # one check: files new messages, prints a count
npm start             # dashboard at http://127.0.0.1:8787, checks Gmail every minute
```

When that looks right, stop it with Ctrl-C and install the background service:

```sh
deploy/install-launchd.sh      # starts at login, restarts if it stops; log in data/logs/service.log
deploy/uninstall-launchd.sh    # to remove it
```

Keep Obsidian open on the Mac mini: add it under **System Settings → General → Login Items**. Notes only reach your other devices while Obsidian runs.

### Opening the dashboard from your laptop (optional)

By default the dashboard only answers on the Mac mini itself. To reach it from your home network:
1. Run `node dist/src/cli.js token`.
2. In the config, set `dashboard.host` to `"0.0.0.0"` and `dashboard.token` to that value, then restart the service.
3. Open `http://<mac-mini-name>.local:8787/?token=<token>` once in your browser. It remembers you after that.

The connection is plain HTTP inside your home network. Don't forward the port on your router.

## Monthly expenses agent (Bea Nekretnine d.o.o.)

Once a month Ivana Nikolić, the company's accountant, emails a list of expenses on the bank statement that have no receipt yet. The agent finds those receipts and prepares your reply. You start it from the dashboard (**Monthly expenses →**, or `http://127.0.0.1:8787/expenses`) with **Run reconciliation**; it takes a few minutes.

**It never sends anything.** The reply is saved as a Gmail draft in Ivana's thread for you to read and send. It never buys, pays, cancels, signs out or types a password on Amazon.de, Claude or OpenAI.

### What a run does

1. Finds Ivana's latest expenses email (from the addresses under `expenses.accountant.emails`, last 45 days). A newer "thanks, received" from her is skipped for the request before it. If you already replied to that email, the dashboard says so.
2. Claude reads the email, in Croatian or English, with any PDF, picture or CSV she attached, and lists each expense still missing a receipt: vendor as she wrote it, date, amount, currency. If the latest email narrows the list ("još fali samo Amazon"), only what is still missing is listed. A spreadsheet attachment (.xlsx) is not read: the dashboard names it so you check it yourself.
3. For each expense, Gmail is searched (for a vendor the agent doesn't know, by the distinctive word of Ivana's line: "Sp Tesmart Gmbh" is searched as `tesmart`) from a week before the charge to 3 days after: mail from the vendor's own domains, and mail naming the vendor with a receipt word (receipt, invoice, račun, Rechnung). Ivana's mail and your replies to her are never taken for receipts. Claude picks the receipt among the best five, or none.
   - The receipt's PDF attachments are saved. A receipt that is only an email (no PDF) is printed to PDF, with scripts off and nothing loaded from the internet.
   - Same currency but a different amount, or a pick Claude was unsure of: the receipt is saved but marked **Check this** and left out of the draft until you tick it. A USD receipt for a EUR charge is fine: the bank converted it, so the amounts cannot be compared.
   - One receipt is never used for two expenses.
4. What Gmail does not have is looked for on **Amazon.de** (the Bea Nekretnine account), **Claude** (`claude.ai/settings/billing`) and **OpenAI** (platform billing history, or the ChatGPT plan). Claude drives a browser signed in with the agent's own profile, with tools that can only open this portal's pages, click links, choose a filter and download. Checked in code, not left to the model: other sites are refused; checkout, cart, pay, cancel, return, sign-out and payment-method pages are refused and cut at the network; buttons such as "Kaufen", "Pay now", "Cancel plan" or "Rechnung anfordern" are refused; form submissions are blocked. A sign-in or "verify you are human" page stops that portal for the rest of the run; the dashboard tells you to sign in again and names a screenshot of what the portal showed (in `data/expenses/screenshots/`).
5. **Receipts that exist only as photos** (restaurant slips, taxis) are looked for in Apple Photos when `expenses.photos.enabled` is true. The first search covers photos from the day before the charge to two days after; Claude sees them shrunk, keeps only the receipts and reads merchant and total from them, and code matches the total and the name. Nothing further away is looked at without your OK: the dashboard's **Search 2 weeks of photos** button (or `npm run expenses -- photos-wide`) extends the search to 14 days after the charge for the receipts still missing, without sending any photo twice. A photo with the same total but an unclear name, or the right name but another total, waits for your review. Check the access first with `npm run expenses -- photos 2026-11-26`: macOS asks once whether Terminal may control Photos.
6. Receipts are filed in a folder per month inside `expenses.receiptsDir`, one folder per year: `Računi/2026/10 October/`, `Računi/2026/11 November/`, `Računi/2026/12 December/` and so on, for example `Računi/2026/10 October/03 2026-10-12 Claude (Anthropic) 18.00 EUR.pdf`. Each receipt goes to the month of its charge: when her email covers October and November, October's receipts land in `10 October` and November's in `11 November` (a line without a date goes to the month her email asks about). The receipts are numbered by charge date, so a later run keeps the same file names. Change the layout with `expenses.monthFolder`: `{YYYY}` year, `{MM}` month number, `{Month}` English name, `{Mjesec}` Croatian name (`Listopad`), `/` for a subfolder. The default is `{YYYY}/{MM} {Month}`; `{Month} {YYYY}` gives flat folders such as `October 2026`. The year must be in it, so next October never mixes with this one.
7. A reply to Ivana is saved as a Gmail draft in her thread (In-Reply-To and References set), with the receipts attached (up to 18 MB; anything over stays in the folder and is listed). It is in Croatian, lists what is attached and what is still missing, and ends with your Croatian sign-off.
8. The dashboard shows the result, and you get a Notification Center message on the Mac mini (and on your phone if you set `notify.ntfyUrl`). Notifications carry counts only, never amounts or vendors.

On the dashboard you can untick or tick each receipt and press **Update draft**: the same draft is rewritten. Running again for the same email of Ivana's also rewrites the same draft rather than adding a second one, and removes files an earlier run saved that no longer match (never a file you changed or added). Rewriting the draft replaces any edits you made to it in Gmail, so make your own changes after the last run.

### Set it up

1. In `config.json`, fill in the `expenses` section (see `config.example.json`): Ivana's address(es), the mailbox that gets her email and the receipts (`gmail.account`, defaults to the triage account), and `receiptsDir`, an absolute path that will hold the month folders. A folder inside Google Drive for desktop or iCloud Drive works if you want the receipts synced.
2. Let the agent save drafts:
   ```sh
   npm run expenses -- auth
   ```
   This is a second Gmail token, `data/gmail-expenses-token.json`, so the triage service keeps its read-only one. Google has no drafts-only permission: the `gmail.compose` permission this asks for also allows sending, but the agent's code only reads mail and saves drafts. If the expenses mailbox is on a different Google Workspace domain from your OAuth app, sign-in fails with an "Internal" app; create the OAuth client in that domain instead.
3. Install the browser once and sign in to each portal in the agent's own profile (`data/browser-profile`), on the Mac mini:
   ```sh
   npx playwright install chromium
   npm run expenses -- login amazon     # sign in with the Bea Nekretnine account, then close the window
   npm run expenses -- login claude
   npm run expenses -- login openai
   ```
   Google often blocks "Sign in with Google" in automated browsers, so use email sign-in for Claude and OpenAI, or set `expenses.browser.channel` to `"chrome"` to use your installed Google Chrome. Amazon asks to sign in again from time to time; the dashboard says when. Sign in and run with the same network: a VPN that changes your address between the sign-in and the run (or during it) makes Amazon ask for the sign-in again. Tick **Keep me signed in** on Amazon's sign-in page.
4. Check: `npm run expenses -- status`, or the **Setup** panel on the dashboard. Then restart the service (`deploy/install-launchd.sh` again) so the dashboard has the Run button.

Vendors that recur (Granola, Wispr Flow, Notion, Claude, OpenAI, Amazon) are built in with their sending domains. Add others, or change these, under `expenses.vendors`. An expense from a vendor not in the list is still searched for by name in Gmail.

To hand over several receipt files at once, let the agent sort them: `npm run expenses -- add-files --latest 6 ~/Downloads` (or name the files). Claude reads seller, date and total on each, and each file goes to the missing expense with the same total; a file that fits nothing, or two expenses equally, is listed and left out. A receipt you forwarded to yourself later (subject "Fwd:"), one that arrived or was re-sent weeks after the charge (Uber's "resend receipt"), or one in Trash is found by the next run, judged by the date and amount printed in the receipt; spam is never searched. Archived mail, including what Superhuman auto-archives, is always searched. To send files along for context without tying them to an expense (an order's second invoice, a credit note): `npm run expenses -- attach-extra <files>`; the draft lists them under "U prilogu su i dodatni dokumenti".

To attach a receipt to one expense yourself, see the numbers with `npm run expenses -- lines`, then `npm run expenses -- add <number> ~/Downloads/invoice.pdf [more files]`. The files go to the month folder and into the draft, and later runs for the same email keep them.

You can also run it from a terminal: `npm run expenses -- run`. Only one run happens at a time, across the service and the terminal.

### Privacy

- **Sent to Claude:** Ivana's email and its PDF, picture or CSV attachments; for each expense, the text (up to 3,500 characters) and attachment names of up to five candidate emails; and, in the portal fallback, the text and links of the billing pages it opens. Receipt PDFs themselves are not sent.
- **Stored on the Mac mini:** the run records (`data/expenses/runs/`), the draft token and the browser profile with your Amazon, Claude and OpenAI sessions, all in the private `data/` folder. Treat the browser profile like a password.

## Privacy and safety

- **Sent to Claude:** the text of in-scope messages, up to six earlier messages in each thread, and the senders' names and addresses. Attachments are not sent; only their names and sizes are.
- **Messages are treated as untrusted data.** The model that reads them has no tools. It is told never to follow instructions inside a message, and requests to change bank details or move money are flagged as possible fraud. The sender's display name is never placed among the trusted facts in the prompt.
- **Notes are inert.** Email text is escaped before it goes into a note, so a message cannot load images, run code or add tags in Obsidian.
- **Stored on the Mac mini:** the message store, Gmail token and logs are in `data/`, readable only by you.
  - FileVault encrypts them on disk. With FileVault on, macOS turns automatic login off, so after a power cut the service starts only once someone logs in.
  - With FileVault off, the Mac starts unattended, but legal notes and tokens sit unencrypted on disk. `npm run doctor` shows which way you have it.
- **Obsidian Sync:** with standard encryption, Obsidian's servers can read the notes, including the legal matter. You chose to sync everything either way; the dashboard shows the current setting.

## Development

```sh
npm test               # builds, then runs the unit and end-to-end tests (fake Gmail and Claude; the
                       # portal test drives a real Chromium against a local fake billing site)
npm run typecheck
ANTHROPIC_API_KEY=... npm run eval:expenses   # live check of Claude's two judgment calls (about 15 requests)
```

CI (`.github/workflows/ci.yml`, GitHub Actions) runs on every pull request and every push to `main`: it installs with `npm ci`, installs Chromium, builds (which type-checks) and runs all tests, the browser tests included; in CI a missing Chromium fails them instead of skipping them. The live eval costs money, so it runs only when you start it: **Actions → CI → Run workflow**, tick **live eval**. It needs the repository secret `ANTHROPIC_API_KEY` (**Settings → Secrets and variables → Actions**).

The code is in `src/`:
- `gmail/`: OAuth, reading messages, parsing, links into Gmail
- `scope.ts`: sender rules
- `triage/`: prompt, schema, Claude call
- `obsidian/`: notes and attachments
- `store/`: SQLite
- `server/`: dashboard
- `notes.ts`: keeps each thread's note in line with the store
- `pipeline.ts`: ties the pieces together
- `doctor.ts`: setup checks
- `expenses/`: the monthly expenses agent: `agent.ts` runs it, `extract.ts` and `match.ts` are the two Claude calls, `search.ts` the Gmail search, `portals/` the browser fallback and its guard, `draft.ts` the reply, `service.ts` one run at a time for the dashboard
