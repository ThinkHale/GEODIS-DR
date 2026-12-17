# Badge Crosscheck: automated sync setup

This wires the Badge Crosscheck tool up to Power Automate so recruiters see
current discrepancies with no upload step. Manual upload still works as a
fallback the whole time, nothing about today's tool changes if you skip this.

## How it fits together

```
Beeline email  ---> Power Automate flow 1 ---\
                                               >---> Cloud Function ---> Storage (snapshots/latest.json)
CRM email      ---> Power Automate flow 2 ---/                                 |
                                                                                v
                                                              GitHub Pages tool fetches it on load
```

Two independent Power Automate flows, one per report. Each POSTs its raw
Excel file to a Cloud Function whenever its email arrives. The function saves
the file, re-reads whatever it has for the other report, and recomputes the
full reconciliation (same rules as the browser tool, same shared code) into
one JSON file. The page just fetches that file.

## Files in this delivery

- `reconcile-core.js`: the matching and recommendation logic. Used by both
  the browser tool and the Cloud Function. Don't edit this in two places,
  there's only one copy that matters (`functions/reconcile-core.js` is a
  copy for deployment, keep them identical, see note at the bottom).
- `functions/index.js`: the Cloud Function.
- `functions/package.json`: its dependencies.
- `index.html`: the updated tool. Drop this and `reconcile-core.js` into the
  same GitHub Pages folder, replacing what's there now.

## 1. Firebase project

If you don't already have one for this: [console.firebase.google.com](https://console.firebase.google.com),
create a project. Free tier (Spark plan) covers Cloud Storage; Cloud
Functions on the newer 2nd-gen runtime typically requires the pay-as-you-go
Blaze plan, but stays inside the free monthly quota for a low-volume internal
tool like this (a couple of requests a day). Worth double-checking current
Firebase pricing/plan requirements before you commit, since these change.

Enable **Cloud Storage** for the project (Build > Storage > Get started).

## 2. Storage security rules

The page needs to *read* the snapshot without logging in, but nothing should
be able to *write* to Storage except the Cloud Function (which uses trusted
Admin SDK credentials and bypasses these rules entirely). In Storage > Rules:

```
rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /snapshots/{allPaths=**} {
      allow read: if true;
      allow write: if false;
    }
    match /raw/{allPaths=**} {
      allow read: if false;
      allow write: if false;
    }
  }
}
```

This keeps the raw uploaded files (`raw/`) private, since those are the full
unfiltered exports, and only exposes the computed snapshot publicly.

> **This is no longer the rule to use.** See
> [Turning sign-in on](#turning-sign-in-on) below: the snapshot is the roster,
> and `allow read: if true` means anybody holding the URL has it without signing
> in. The current rule refuses public reads and the tool fetches the snapshot
> through the Cloud Function instead, which checks the account first.

## 3. Deploy the Cloud Function

Install the Firebase CLI if you don't have it (`npm install -g firebase-tools`),
then from the folder containing `functions/`:

```
firebase login
firebase init functions        # point it at your existing project, choose JavaScript
```

Copy `functions/index.js`, `functions/package.json`, and
`functions/reconcile-core.js` into the `functions/` folder it creates
(overwrite what the wizard scaffolds).

Set the shared secret (pick your own random string, this is what proves a
request actually came from your Power Automate flow):

```
firebase functions:secrets:set SYNC_KEY
```

Deploy:

```
firebase deploy --only functions:syncReport
```

The CLI prints an HTTPS URL when it finishes, something like:

```
https://us-central1-YOUR-PROJECT.cloudfunctions.net/syncReport
```

That's the endpoint Power Automate will POST to. (Exact command names and
flags can shift between Firebase CLI versions, if any of this doesn't match
what you see, the `firebase deploy` and `functions:secrets` docs will have
the current syntax.)

## 4. Point the tool at your snapshot

Once the function has run at least once, the snapshot lands at
`snapshots/latest.json` in your default Storage bucket. The browser does **not**
read it from there: it asks the Cloud Function for it, so the account check runs
first. Open `index.html` and find this line near the bottom of the script:

```js
const SNAPSHOT_URL = 'https://YOUR-FUNCTION-URL/?snapshot=1';
```

Point it at the same function URL the rest of the tool uses. That's the only code
change needed to turn on auto-sync.

(This used to be a `https://storage.googleapis.com/...` link straight to the
file. That worked, and it also meant anybody with the link had the whole roster
without signing in — see [Turning sign-in on](#turning-sign-in-on).)

## 5. Route the report emails into their own folders

Do this part first, it needs nothing but your own Outlook and takes a few
minutes. The idea: get Outlook to pre-sort each report into its own folder
the moment it arrives, so the Power Automate trigger can just watch a folder
instead of trying to filter on sender or subject.

**Create the folders.** In Outlook, right-click your mailbox name > New
Folder. Create a parent folder, e.g. `Badge Sync`, then two subfolders
inside it: `Beeline` and `CRM`.

**Create a rule for each report.** Settings (gear icon) > Mail > Rules >
Add new rule (or Home > Rules > Manage Rules in desktop Outlook):

- Rule 1: *Condition* From contains `<the Beeline export sender address>`
  (or Subject contains `<the report's subject line pattern>`, whichever is
  more reliable). *Action* Move to `Badge Sync/Beeline`.
- Rule 2: same shape, matching the CRM export, moving to `Badge Sync/CRM`.

Pull up a recent instance of each report email to get the exact From
address and Subject text to plug in. If either report doesn't have a
consistent sender (e.g. it comes from a shared distribution address that
also sends other things), Subject is usually the safer condition to filter
on.

**Point the flow at the folder.** In each Power Automate flow, the "When a
new email arrives (V3)" trigger has a Folder field, click the folder-picker
icon next to it and choose `Badge Sync/Beeline` (or `/CRM`) instead of the
default Inbox. With the rule already doing the sorting, the trigger doesn't
need any From/Subject filter at all, only mail that belongs there ever
lands in that folder.

## 6. Power Automate flows

Build two flows, structurally identical, one per report, each watching its
own folder from step 5:

**Trigger:** "When a new email arrives (V3)" (Outlook/Office 365), Folder
set to `Badge Sync/Beeline` or `Badge Sync/CRM`.

**Get attachment content:** standard step, gives you the file as base64
already (most Outlook connectors do this natively).

**HTTP POST:**
- URL: `https://.../syncReport?type=beeline` (or `?type=crm` for the other flow)
- Headers: `x-sync-key: <the secret you set>`, `Content-Type: application/json`
- Body: `{ "fileBase64": "@{base64(triggerOutputs()?['body/attachments'][0]?['contentBytes'])}" }`
  (exact expression depends on which trigger/connector you use, this is the shape)

That's it per flow. No coordination needed between the two, the function
handles "I only have one file so far" gracefully and just waits.

## 7. Test it

1. Manually POST a Beeline file (Postman, curl, or just run the flow once
   with a real email) and check the function logs, it should report
   `computed: false, waiting on crm`.
2. POST the CRM file the same way. Now it should report `computed: true`
   with counts that match what you'd see running both files through the
   manual upload tool.
3. Open the GitHub Pages URL. It should show the synced banner immediately,
   no upload needed.
4. Click "Run a manual check instead" to confirm the fallback still works
   exactly as before.

## The CRM file comes from OneDrive now, not from an RC email

RC is retired. The `?type=crm` slot is fed by the Dynamics CRM view **All GEODIS
Actives**, which the `crm-reports` job on Cody's Mac pulls every weekday at 06:30
(GlobalProtect has to be connected, because CRM is internal only) and writes to
OneDrive as `CRM Reports/All GEODIS Actives.xlsx`, overwriting it in place.

The flow is **CRM Automation - GEODIS**, a copy of the RC flow with the email half
replaced:

1. **Trigger:** OneDrive for Business, *When a file is modified (properties only)*,
   Folder `/CRM Reports`, Include subfolders **No** (the dated copies in `Archive/`
   must not post).
2. **Condition:** *Name* is equal to `All GEODIS Actives.xlsx`. Four reports land
   in that folder each morning and only this one belongs to the suite.
3. **Get file content** (OneDrive for Business), File = the trigger's *Id*.
4. **HTTP** `POST …/?type=crm`, the same `x-sync-key` header as before, body:

```json
{ "fileBase64": "@{body('Get_file_content')?['$content']}" }
```

What the function reads off the view, by header: `Badge Number`, `First Name` +
`Last Name` (falling back to `Employee`), `Employee Number` (the EID, the same
number RC called Legacy Contact ID), `Start Date`, and `Company` (the
`GEODIS/Beeline/<site>/<city>/<building>` path RC called Account). The view has no
status column, so it must stay filtered to active assignments. A mobile-phone
column (any header with "mobile", "cell" or "phone" in it) is read as the
associate's number. The crm-reports job ends the file with two more columns, `CRM Assignment Id` and
`CRM Employee Id` (`id_columns: true` on this report in its config.yaml). They
are found by their GUID shape and become the "Open in CRM" links on profiles and
tasks (`https://crm.employbridge.net/main.aspx?etn=cda_assignment|cda_employee&pagetype=entityrecord&id={...}`).
A file without them still works; it just has no links.

A file with fewer than 60% of the people in the stored one is refused with a `409`
and nothing is overwritten: CRM sometimes returns part of a view, and a short file
would otherwise mark everybody it left out as missing from the CRM. If the drop is
real, post the file once with `&force=1` on the URI.

### Ends: the CRM ends report

The crm-reports job also saves **All GEODIS Ends (30 Days)**: the same columns as
the actives view, plus `Actual End Date` and `Reason Left`, for every GEODIS
assignment ended in the last 30 days. The Power Automate flow
**CRM Ends Automation - GEODIS** (a copy of the CRM flow, built 2026-12-08) posts
it to `?type=ends` whenever `CRM Reports/All GEODIS Ends (30 Days).xlsx` changes
in OneDrive, the same way the CRM flow posts the actives file.

Somebody on it who is still active in Beeline becomes **End in Beeline**, with
CRM's own wording: *ended in CRM on 11/20/2026 (reason: Disch - Attendance,
Pointed Out)*. Its end date and reason also fill the End date and End reason on
the profile.

- **A file without `Actual End Date` is refused** (`400`, nothing saved), so the
  actives file posted to the wrong slot cannot pass for a month with no ends.
- **A Beeline start after the CRM end is a return, not an end.** The person is
  left as "add to CRM", and the reason says they ended an earlier assignment.
- **Where it and the ledger below both name somebody, the report is believed**:
  it has the real date and a reason; the ledger only knows the day they were
  first missed.
- The response says what it read: `"ends": { "rows": 697, "endInBeeline": 82 }`.

### Ends: who dropped off the file

The CRM actives view also says who has gone, by who is missing from it. So an
end is read from the gap between two files as well: every time a CRM file arrives it is
compared with the one it is about to replace, and anybody on the old file who is
not on the new one is written to `raw/crm-ended.json` with the day they were
first missing. That list is what turns "active in Beeline, not in the CRM" into
**End in Beeline**, with a reason that reads *no longer on the CRM actives list
(dropped off between 12/7 and 12/8)*.

What to know about it:

- **The date is the first day missing**, not the day the assignment ended. The
  pull runs on weekday mornings, so a Friday end shows as Monday. The reason
  carries both ends of the gap.
- **A row is the same row if its Assignment Number or its Badge Number is still
  there.** Correcting a badge, keying one for the first time, or re-entering an
  assignment under a new number does not read as an end.
- **Somebody who comes back is taken off.** A pull that came through a few rows
  short (too few to trip the 60% refusal above) lists those people for a day and
  clears them when the next full file arrives. Nothing needs undoing by hand.
- **A missed day loses nothing.** The comparison is with whatever file is stored,
  however old; the gap in the reason is just wider.
- **Entries are dropped after 90 days.**
- **The first CRM file after the RC export is not compared with it.** They are
  different reports, and everybody whose badge was keyed differently in the two
  systems would have "ended" on the day of the switch. Ends start being read from
  the second CRM file.
- A ledger that cannot be read fails the upload (`500`, nothing saved) rather than
  being rewritten from empty; the flow's retry puts it right.

The response to a CRM post says what changed, which is the quickest way to check
a run: `"ended": { "added": 3, "returned": 0, "listed": 41 }`.

The old **RC Automation - GEODIS** and **Ends Automation - GEODIS** flows were
turned off on 2026-12-03; both had last run on 2026-11-06, and stay off: the CRM
ends report has its own flow (above). `?type=rcended` still
accepts an RC "Ended Assignments" file, and one left in storage
(`raw/rcended-latest.xlsx`) is still read beside the ledger until it is deleted.

## The daily 30-day timesheet report: hours changed after a week closed

Beeline's **30 Day Timesheets** report, emailed daily, feeds Payroll › Beeline
hours. It has one row per person, week and assignment:

`First Name | Last Name | Units | Date | Date | Submitted Date | User Name | Location Name`

- **Units** is the hours.
- The first **Date** is the assignment start. The second is the week ending,
  told apart by holding Sundays.
- **User Name** is the Kronos id. It is the same value as Beeline's *Kronos
  ID-text*, which is how a row reaches a badge and a market: the stored Beeline
  export is the lookup. On the first real file, 10,770 of 10,817 person-weeks
  matched, all at the building the hours were worked at.
- **Submitted Date** is the last time the row was sent to Beeline, so on a
  changed row it is the day the change landed. It is shown as the report writes
  it; the time zone is Beeline's.
- A row with **no Submitted Date** is a timesheet nobody has submitted. Its
  Units are a placeholder (40, 50, 32, 66.65), not hours worked, and it is
  listed even for weeks that have not ended. Such a row counts as **0 hours**
  everywhere: Hours on file, the changes, and Paid vs Beeline. When it is
  submitted later, that is recorded as hours landing (0 to the real figure).
  The 2026-12-07 report had no Submitted Date column at all, so in a pull
  where no row has one, every row counts as before.

### What is watched

The current week changes every day, because Kronos sends hours as they are
worked, and the bulk submission for a week lands around 8 PM the Tuesday after
it ends. Neither of those is a change worth chasing. So:

- A week **closes** at midnight (Chicago) at the start of the Wednesday after it
  ends. The Hours tab shows that as its close time; a close time set by hand on
  that tab wins.
- The **first pull after the close is the baseline** for that week.
- Every pull for **14 days after the close** is compared with the one before it.
  Any difference in a person's hours for that week (added, taken away, or the
  person added or dropped) is recorded on the week as a change *after close*.
- Before the close a week's pulls are stored but not compared. After the 14
  days they are still stored, but no longer compared.

Each change:

- shows on **Payroll › Beeline hours** for its week, with when it landed in
  Beeline;
- is a **task** in the Tasks queue ("Hours changed · name · week ending · +4
  (38.5 to 42.5)"), urgent four hours after the suite saw it, the same rule
  as a payroll discrepancy. Marking it reviewed on the Hours tab finishes it.
  There is no second place to close it;
- is in the **notice** the upload returns, for the flow to email.

Only **Chicago and St. Louis** are followed (`PAYROLL_MARKETS` in
`functions/index.js`). The report covers every GEODIS market and all of it is
stored, but changes in the others are not shown, not tasks and not emailed. To
follow another market, add its name to that list.

The exception is a week whose payroll registers are in, for a change in a
market those registers pay. That change is still recorded on its week, but it
is not a task and is not emailed. Paid vs Beeline compares the same hours with
what was actually paid, and raises a task only when somebody is owed (see
*What is owed*, under the payroll register). A change already on the open
list leaves it once the register arrives.

Two days are not covered: a change made after Wednesday's pull has been
taken, but before the bulk submission is final, lands in the baseline. A week
that arrives with under 60% of the people it had last time is skipped (not
read as everyone being removed), and the response says so. If the drop is real,
post the file again with `&force=1`.

When the flow first runs, any week already inside its 14 days has no earlier
pull to compare with, so that run is its baseline. Changes show from the second
day.

### The flow

Make it a copy of **Beeline Automation - GEODIS** (Save As), because that one
already turns an emailed attachment into the right POST:

The flow is built: **Timesheets Automation - GEODIS** (made 2026-12-04, left
turned off until the function with `?timesheets=1` is deployed).

1. **Trigger:** *When a new email arrives (V3)* on the **Beeline** folder,
   attachments included, **Subject Filter** `30 Day Timesheet Report` (the
   email's subject is "Geodis - 30 Day Timesheet Report", singular "Day", and
   the attachment is "30 Day Timesheets.xlsx"; the filter is a substring match,
   so "30 Days" never fires). The email comes
   from the same Beeline sender as the assignments export, so it is expected
   in the same folder; if it lands somewhere else, change the trigger's folder.

   **Beeline Automation - GEODIS** got the matching guard the same day: its
   Subject Filter is `All Assignments Report`, so it no longer posts any other
   Beeline spreadsheet (such as this one) as the assignments export.
2. **HTTP** `POST …/?timesheets=1` with the same `x-sync-key` header, body
   `{ "fileBase64": <the attachment's contentBytes> }`, exactly as the Beeline
   flow sends it.
3. **Condition:** `body('HTTP')?['changes']` is greater than `0`.
4. **If yes:** *Send an email (V2)* to yourself, Subject
   `body('HTTP')?['notice']?['subject']`, Body `body('HTTP')?['notice']?['html']`.
   The body is a table of every change: associate, badge, week, before, after,
   the change, when it landed in Beeline, and market. It ends with a link to
   the Hours tab.

   Since 2026-12-11 the same email also lists, first, anybody newly owed hours
   (*What is owed*). `changes` counts everything the email lists, so the
   condition needs no edit. `hourChanges` is every change recorded and `owed`
   the people newly owed.

The response also carries `weeks` (each week's state: `open`, `watched`,
`past`, and whether this run was its baseline), `unmatched` (Kronos ids not in
the Beeline export) and `warnings`, which are worth a look in the run history
when something seems off.

The notice covers every market in the report (the report is the whole GEODIS
program, not one branch). In the suite, the market picker narrows the tasks
the usual way.

Stored: each week's pulls on `payroll/periods/<week ending>.json` (the latest
pull keeps its rows, older ones their totals), the unreviewed changes in
`payroll/open-changes.json`, and the last file as `raw/timesheets-latest.xlsx`.

## Automating the Beeline requisition exports

The two Beeline exports land by email each morning:

| Report | Carries |
| --- | --- |
| **GEODIS Open Reqs** | openings, the submitted/declined/offered/hired pipeline, hiring manager, profit centre (which is where the market comes from) |
| **Candidate Status per Req** | who is attached to each req, their Beeline id, job position, work location |

Neither is complete on its own, and both list **one row per (req × candidate)** —
633 rows is 110 requests, not 633.

One flow handles both. Move both reports into a single Outlook folder, point the
flow at that folder, and it posts every attachment that lands there to
`?reqSync=1`. **Which report a file is, is worked out from its columns**, not
from the file name or the subject line — so the two can share a folder, the
export can be renamed, and neither can be filed as the other.

### 1. One Outlook folder, two rules

Right-click the mailbox → **New Folder**, e.g. `Beeline Reqs`. Then
Settings → Mail → **Rules** → Add new rule, once per report:

- *Condition:* Subject contains `<the report's subject text>` — Subject is
  usually safer than From, since both reports come from the same Beeline sender.
- *Action:* Move to `Beeline Reqs`, and tick **Stop processing more rules**.

Pull up a recent copy of each email to get the exact subject text. Both rules
target the **same** folder.

### 2. The flow

**Trigger:** *When a new email arrives (V3)* — Folder: `Beeline Reqs`,
**Only with attachments: Yes**, Include Attachments: **Yes**.

In the trigger's **Settings**, set **Concurrency control** to **On** with a
**Degree of parallelism** of **1**. Both reports arrive at the same minute, and
each one rewrites the shared `reqs/sync.json`. If the two runs reach the
endpoint together, the second write erases the first one's date. That happened
on 2026-12-11: Candidate Status landed, but the suite still said it was from
Dec 7. With a limit of 1, the second email's run waits for the first to finish.
Power Automate does not let this setting be turned off again afterwards.

**Action:** *Apply to each* over `triggerOutputs()?['body/attachments']`, with a
**Condition** inside it and the **HTTP** action in the condition's *If yes* branch.
Looping matters: if a morning's mail ever carries both reports on one message,
both get posted.

The condition keeps signature logos and inline images — which arrive as
attachments too — from being posted and failing the run. Build it with the
card's own controls, **not** as a pasted expression: two rows joined by **Or**,
each picking **Name** from the dynamic content panel with the **ends with**
operator, against `.csv` and `.xlsx`.

A single `or(endsWith(…), endsWith(…))` expression looks tidier and returns
`false` two different ways without erroring. The right-hand box stores what you
type as *text*, so a boolean `true` on the left is compared against the string
`"true"` and never matches; and an expression pasted into the left box as plain
text stays a literal string rather than being evaluated. Picking **Name** from
the panel keeps the comparison string-to-string and gets the loop name right
for you.

Both extensions on purpose: the reports arrive as `.csv` today
(`GEODIS Open Reqs09-01-2026.csv`) and the endpoint reads either, so accepting
both costs nothing and removes a way for this to break quietly.

When a condition comes back `false` unexpectedly, open the **Condition** action
in the run history and read its **inputs** — it prints the two values it
actually compared, which names the cause immediately.

- Method: `POST`
- URI: `https://syncreport-eusvh7xq5q-uc.a.run.app/?reqSync=1`
- Headers: `x-sync-key: <the SYNC_KEY secret>`, `Content-Type: application/json`
- Body:

```json
{
  "fileBase64": "@{base64(items('Apply_to_each')?['contentBytes'])}",
  "fileName":   "@{items('Apply_to_each')?['name']}"
}
```

Keep the `base64()`. Without it this connector sends the attachment as raw file
content. A `.csv` survives that, because it is text, but an `.xlsx` is corrupted
on the way, and the endpoint refuses it with a 400 that names this fix. That is
how Candidate Status per Req went quiet from Dec 8 while Open Reqs kept
landing. The endpoint decodes whatever `base64()` produces, including
base64-of-base64 and a `{"$content-type":…,"$content":…}` envelope.

### 3. What it does with each file

1. Refuses anything without a `Request-ID` column, **without touching what is
   already stored** — a rule that fires on the wrong email cannot wipe a
   working report.
2. Saves the raw file under whichever half it turned out to be.
3. Rebuilds the board from **every** stored half and writes the `requisitions`
   and `reqCandidates` collections.

Step 3 is why nothing waits for the second email. The 06:00 reqs export
publishes immediately; the 06:05 candidate export adds to it. Without it, the
first email of the day would publish a board with no candidates on it and wipe
the list the previous morning left.

Requests **typed into the suite by hand are left alone**, and a req that has left
Beeline keeps its record with only its Beeline half cleared — the workbook or a
person may be the only thing that knows about it.

### 4. Check it

Beeline Requests shows a bar naming each half, when it last arrived, and how many
rows it carried. The halves are aged **separately** on purpose: the failure that
actually happens is one Outlook rule breaking while the other keeps working,
which otherwise looks like a perfectly current board carrying last week's
candidates. Past 30 hours — a missed morning — that half goes loud.

To test without waiting for tomorrow's email, POST a saved copy of either report
to the endpoint directly (see the curl below). That proves the function, the key
and the parsing independently of whether the Outlook trigger fired — which is the
split you want when something is not working, because they fail for different
reasons and the flow run history only tells you about the second one.

```sh
# base64 the file, post it, and read back what the endpoint made of it
python3 -c "import base64,json,sys;print(json.dumps({'fileBase64':base64.b64encode(open(sys.argv[1],'rb').read()).decode(),'fileName':sys.argv[1]}))" \
  "GEODIS Open Reqs.xlsx" > /tmp/req.json
curl -s -X POST "https://syncreport-eusvh7xq5q-uc.a.run.app/?reqSync=1" \
  -H "x-sync-key: $SYNC_KEY" -H 'Content-Type: application/json' \
  --data @/tmp/req.json | python3 -m json.tool
```

The manual **Add an export by hand** panel stays exactly as it is, for a report
that did not arrive or an off-cycle pull.

## The payroll register: what payroll actually paid

Each week, usually Wednesday evening, PLX payroll emails each branch a
confirmation, "Payroll for branch 20062 has completed", with the register
attached (`pr142-<n>-<YYYYMMDDHHMMSS>.csv`, one row per check). It is the
record of what was **paid**, so it is the source for telling whether Beeline
hours were added after payroll closed. **Payroll › Paid vs Beeline** compares
it with the latest Beeline 30-day timesheet pull for the same week.

### What is read

- **PYM-EMPLOYEE** is the EID. It reaches a badge through the CRM: the actives
  file, the ends report, and then the list of who has dropped off the actives
  file, so a person who has ended still matches even when the ends report is
  behind.
- **PYW-HOURS-4** is the hours, summed per person, since one person can have
  more than one check.
- **PYM-CHECK-DATE** is a Friday. The week paid is the one ending the Sunday
  before it.
- **PYM-PROCESS-LEVEL** / **PRS-NAME-2** is the branch.
- The time stamp in the **file name** is when payroll ran (Central). A Beeline
  row submitted after it is flagged *added after payroll*.

Subtotal rows, which have no employee, are skipped. Pay amounts are **not
stored**: only EID, name, hours and check count are kept.

When the EID cannot be matched, a person can still be matched by name, but
only when the name is unique on both sides. Differences of 1 hour or less
count as a match: the register and Beeline round differently.

Each person lands in one of these groups:

| Group | Meaning |
|---|---|
| Matches | paid hours = Beeline hours |
| Beeline above paid | Beeline has more hours than were paid; *after payroll* if submitted after the run |
| Paid above Beeline | more was paid than Beeline shows (usually PTO or holiday pay) |
| In Beeline, not paid | in a market these registers pay, but on no register this week |
| Paid, not in Beeline | a GEODIS associate who was paid, with no Beeline hours |

Associates on other clients are counted but not listed.

### The flows

All three flows are built and turned on (2026-12-11). Each one is a Save As
of **Req Activity - GEODIS**: it loops over the attachments, keeps
`.csv`/`.xlsx`, and posts each one.

| Flow | Trigger folder | Subject Filter |
|---|---|---|
| **Payroll Register 20062 - GEODIS** (Bolingbrook/Chicago) | Inbox › Automations › **20062 Payroll** | `Payroll for branch 20062` |
| **Payroll Register 20078 - GEODIS** (Shorewood, IL; Chicago associates) | Inbox › Automations › **20062 Payroll** | `Payroll for branch 20078` |
| **Payroll Register 30080 - GEODIS** (Granite City/Edwardsville) | **Edwardsville** | `Payroll for branch 30080` |

Both Chicago branches use the one folder, and the subject decides which flow
picks up an email. The Outlook rule that moves the 20078 email must move it
into **20062 Payroll**. Without the filters, each Chicago flow would also post
the other branch's file.

The Subject Filter is a substring match, so a forwarded "FW:" subject still
fires.

The HTTP step is `POST https://syncreport-eusvh7xq5q-uc.a.run.app/?payrollRegister=1`
with the usual `x-sync-key` header and this body:

```json
{
  "fileBase64": "@{base64(items('Apply_to_each')?['contentBytes'])}",
  "fileName": "@{items('Apply_to_each')?['name']}"
}
```

`base64()` is required here too: without it the attachment arrives as raw
bytes and is read wrong. The **file name must be sent**, because the payroll
run time is read from it.

Each register is stored at `payroll/registers/<week ending>/<branch>.json`.
Posting the same branch and week again replaces it. A file with no paid rows,
no check date or no branch is refused with a 400, and nothing is saved. The
response carries `weekEnding`, `people`, `hours`, the comparison `summary` and
any `warnings`.

**Why 20078.** Branch 20078 (Shorewood, IL) pays some Chicago GEODIS
associates: 33 in the week ending 2026-12-06. Without its register, those
people show as *In Beeline, not paid*. Another branch found doing the same
needs a fourth copy of the flow, with its own Subject Filter.

### The Branch Summary

After payroll closes, Time Collection sends "[branch] Branch Summary [MM.DD.YYYY]"
for each branch (20062, 20078 and 30080; Cody was added to the 20078 list on
2026-12-11). Its first sheet, **BBR**, breaks
each check into pay lines with the client, week ending, pay type and
processing method (Payroll, MCR for a manual add, PBA for an adjustment). The
register says how many hours were paid; the BBR says what they were.

It goes to the same `?payrollRegister=1` call. The server recognizes it by its
`Emp ID` and `Pay/Bill Type` columns and stores it at
`payroll/branch-summaries/<week ending>/<branch>.json`. Only the employee
number, client, week, pay code, method and hours are stored, not names or pay.
A summary that arrives before its register is kept until the register comes.

| Flow | Trigger folder | Subject Filter |
|---|---|---|
| **Branch Summary 20062 - GEODIS** | Inbox › Automations › **20062 Payroll** | `20062 Branch` |
| **Branch Summary 20078 - GEODIS** | **Inbox** | `20078 Branch` |
| **Branch Summary 30080 - GEODIS** | **Inbox** | `30080 Branch Summary` |

All three are Save As copies of the register flows and use the same HTTP step.
If an Outlook rule ever moves the 20078 summary out of the Inbox, point that
flow's folder at the new place. The
20062 subject is "Branch summary" with a lower-case s, so its filter stops at
"Branch". It shares **20062 Payroll** with the two Chicago register flows; the
subjects keep them apart, since none of the three filters matches another's
email. Any attachment that is not a spreadsheet (signature images) gets a
200 with `skipped: true`.

On Paid vs Beeline a difference becomes **Explained by branch summary** when
the summary accounts for both sides of it:
- its GEODIS hours worked for the week (51R/510R/510O) equal Beeline's, and
- all of the person's lines add up to what the register paid.

The rest of the check is then itemized: hours for another client, vacation or
PTO, incentive/show-up/other pay units, and hours for an earlier week. Any MCR
or PBA hour or PTO lines for an earlier week are listed as corrections.
Incentive and shift-differential MCRs are not listed, because they are not
hours.

Lines the summary only partly explains keep their kind, with the breakdown
attached. Hours submitted to Beeline after payroll ran always stay *Beeline
above paid*.

For the week ending 2026-12-06 it explained all 11 of the 20062 differences:
- 28 hours for another client after a GEODIS assignment ended (2 people);
- 10 hours of vacation (3 people);
- a 1-unit regular incentive (4 people);
- show-up and expense adjustments for earlier weeks (2 people).

The 20078 summary explained all six of its differences: five 1-2 unit
incentives, and one person paid 40.66 hours entirely for another client.

For every matching person, the summary's lines added up exactly to the
register's hours.

### What is owed

The comparison is worked out on every read and never stored, so on its own it
cannot remember who was owed, tell anyone, or notice when it was put right.
`payroll/owed.json` does. A week is compared, and the list brought up to date,
whenever:
- a register arrives;
- a Branch Summary arrives;
- the daily 30-day timesheet report includes a week that has registers.

That last one means a week stays watched for about 30 days, for as long as the
report carries it.

An item is an associate-week where Beeline has more than was paid:
- *Beeline above paid*: the difference is owed;
- *In Beeline, not paid*: all of the Beeline hours are owed.

Each item:
- is a **task** in the Tasks queue ("Owed 4 hrs · name · week ending ·
  (paid 36, Beeline 40)"), source *From Paid vs Beeline*, urgent after four
  hours like any payroll task;
- is in the **next morning's email**, once (see the timesheet flow above);
- shows on **Payroll › Paid vs Beeline** beside its line, with a *Mark
  resolved* button. The tab also counts who is still owed across all weeks.

**GIG workers are kept separate** until it is known whether their pay runs only
through these registers. They are told by Beeline's Job Title ("Material
Handler - GIG"). Their items are not tasks and are not in the owed total; the
email lists them under a heading of their own, and only when it is going out
anyway. On Payroll they are under *Raised from › GIG workers* and *Workers ›
GIG only*.

It closes in one of three ways:
- **Corrected.** A later week's Branch Summary has a line for that person,
  for that week, for GEODIS hours worked (an MCR or PBA). If those hours cover
  what is owed, the item closes on its own, noting the check that paid it.
  When an MCR shows no hours, or fewer than owed, the item stays open with a
  note saying where the correction was found, for somebody to confirm.
- **Cleared.** A later comparison no longer shows the person as owed, for
  example because the hours came back out of Beeline.
- **Resolved.** Somebody marks it resolved, saying how it was settled. This is
  for what nothing automatic can see: an off-cycle check, an MCR with no hours
  shown, or not owed after all. A resolved item can be reopened.

An item that was closed reopens if Beeline later rises past what it was
closed at, and it is emailed again. Closed items are dropped after 180 days.

On the first run, week ending 2026-12-06 had one person to raise: 40.64 hours
in St. Louis on no register. No employee number places them, so only *Mark
resolved* can close that item.

### Check it

To test without waiting for Wednesday, post a saved register:

```sh
python3 -c "import base64,json,sys;print(json.dumps({'fileBase64':base64.b64encode(open(sys.argv[1],'rb').read()).decode(),'fileName':sys.argv[1].split('/')[-1]}))" \
  pr142-1234-20261209183000.csv > /tmp/reg.json
curl -s -X POST "https://syncreport-eusvh7xq5q-uc.a.run.app/?payrollRegister=1" \
  -H "x-sync-key: $SYNC_KEY" -H 'Content-Type: application/json' \
  --data @/tmp/reg.json | python3 -m json.tool
```

## Automating the Chicago PLX workbook by email

The workbook lives on GEODIS's SharePoint, in another Microsoft tenant, so no
flow here can read it directly. A PC with access downloads a copy and emails it
to an inbox in this tenant; a flow watching that inbox posts it to the suite.
Each upload refreshes shift tags, open orders and phone numbers, is kept in the
7-day history, and feeds Meeting Prep -- exactly as an upload from the browser
does, except attendance, which still comes from the browser upload.

### 1. The folder

An Outlook rule moves the emailed copy into a folder named **Automation**.
Nothing else needs to land there, but anything that does is harmless: the flow
only posts attachments named like the workbook, and the endpoint refuses
anything that is not an `.xlsx` **without touching what is already stored**.

### 2. The flow

**Trigger:** *When a new email arrives (V3)* -- Folder: `Automation`,
**Only with attachments: Yes**, **Include Attachments: Yes**. Set **From** to
the address the PC sends from, so nobody else's mail can feed it.

**Action:** *Apply to each* over `triggerOutputs()?['body/attachments']`, with a
**Condition** inside it and the **HTTP** action in its *If yes* branch.

The condition is two rows joined by **And**, built with the card's own controls
(see the Beeline section above for why not a pasted expression), each picking
**Name** from the dynamic content panel:

- **Name** *starts with* `PLX`
- **Name** *ends with* `.xlsx`

That keeps signature logos, which arrive as attachments too, from being posted.

**HTTP:**

- Method: `POST`
- URI: `https://syncreport-eusvh7xq5q-uc.a.run.app/?plx=1`
- Headers: `x-sync-key: <the SYNC_KEY secret>`, `Content-Type: application/json`
- Body:

```json
{
  "fileBase64": "@{items('Apply_to_each')?['contentBytes']}",
  "fileName":   "@{items('Apply_to_each')?['name']}",
  "modifiedAt": "@{triggerOutputs()?['body/receivedDateTime']}",
  "via":        "email"
}
```

`contentBytes` may come back as raw base64, base64-of-base64, or a
`{"$content": …}` envelope; the endpoint reads all three.

**Cloning the RC flow instead** works too. That flow fetches each attachment with
*Get Attachment (V2)* and posts `base64(body('Get_Attachment_(V2)')?['contentBytes'])`,
which is the base64-of-base64 shape above. Keep its structure; change the URI to
`?plx=1` and, optionally, add the other fields:

```json
{
  "fileBase64": "@{base64(body('Get_Attachment_(V2)')?['contentBytes'])}",
  "fileName":   "@{body('Get_Attachment_(V2)')?['name']}",
  "modifiedAt": "@{triggerOutputs()?['body/receivedDateTime']}",
  "via":        "email"
}
``` `via: "email"` is
what makes the upload read **Emailed in** under Meeting Prep › Uploads kept.

### 3. Check it

Send the email once by hand. In the run history, the HTTP action's output should
read `{"ok":true,"sync":{"shiftTags":…,"openOrders":…}}`. A `400` names what was
wrong with the file and changed nothing; a `401` is the sync key. Then Meeting
Prep's "Uploads kept" lists it as *Emailed in*.

The same file emailed twice is stored once: an identical workbook only notes
that it was re-sent. This replaces `scripts/push-plx.sh`, which read a synced
OneDrive copy on a Mac; that script still works and posts to the same place.

## Turning sign-in on

Every read and every write now needs a signed-in account. This is the part of the
deployment that can lock the team out if it is done in the wrong order, so it is
worth doing in this one.

### What the roles mean

| Role | Can |
|---|---|
| **Read-only** | See everything. Change nothing. Set deliberately, not a default. |
| **Colleague** | Everything day to day — status changes, documenting the floor, importing reports. **This is what every new account starts as.** |
| **Manager** | Everything a colleague can, plus giving colleagues and other managers a role. Not admin. |
| **Administrator** | Everything, plus the settings panel. |

Anyone with a work email can create their own account; nobody has to be invited,
and it works the moment they are in. **The domain check is the approval** — only
`geodis.com` and `employbridge.com` addresses can create an account at all, and
everybody at those domains is already trusted with the floor.

That is the trade being made, so it is worth stating plainly: a new sign-up can
change time-off statuses and import reports without a second person approving
them. What it cannot do is hand out roles or reach Settings. If that stops being
acceptable — a wider domain added, say — the fix is to set `DEFAULT_ROLE` in
`auth-core.js` back to `'viewer'`, so new accounts land read-only and wait for a
manager.

Approved domains are `geodis.com` and `employbridge.com`. An administrator can
**add** more under Settings → App settings; the two built-in ones cannot be
removed there, so a typo in that field cannot lock everybody out.

### 1. Turn on Email/Password sign-in

Firebase console → Authentication → Sign-in method → **Email/Password** → enable.
Without this every sign-in fails with "Email sign-in is not switched on for this
project yet."

### 2. Make yourself an administrator

Somebody has to be able to grant the first role, and nobody can grant a role
until an administrator exists. Two ways through, and which one you need depends
on whether anybody has signed in yet:

- **Nobody has.** The first account to sign in becomes the administrator
  automatically. Sign in, confirm Settings → Users shows you as Administrator,
  and you are done.
- **People already have accounts.** They will all be read-only, and none of them
  can promote anybody. Set the `ADMIN_EMAILS` environment variable on the
  function — comma-separated — and sign in again; every address listed is raised
  to admin on sign-in.

  ```sh
  echo 'ADMIN_EMAILS=you@geodis.com' >> functions/.env
  firebase deploy --only functions:syncReport
  ```

  `ADMIN_EMAILS` re-grants admin on **every** sign-in by those addresses, so it
  is a standing back door as long as it is set. That is either what you want or
  a hazard, depending on the deployment:

  - **Left set** (what this one does) it is the way back in if every admin
    account is ever lost or disabled. Settings → Users marks those rows *Pinned
    by the deployment* and offers no role control, and the API refuses a role
    change on them with a 409 — because a change that reverts at the next
    sign-in is worse than one that is refused out loud.
  - **Taken out** after the first real administrators exist, the granted roles
    simply stay: they were written to the account, not held in the variable.

  Either way it cannot re-enable a **disabled** account: taking somebody's
  access away stays final.

### 3. Close the public snapshot

Until this is done the sign-in is a locked front door with the window open —
`snapshots/latest.json` is the whole roster, and it was world-readable. In
Storage → Rules:

```
rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /{allPaths=**} {
      allow read, write: if false;
    }
  }
}
```

Nothing needs public read any more. The Cloud Function uses Admin SDK
credentials and bypasses these rules entirely; the browser gets the snapshot from
`?snapshot=1`, which checks the account first.

### 4. Check it

- Open the tool in a private window. You should get a sign-in card and **nothing
  else** — no navigation, no roster, and no reconciliation table underneath it.
- `curl -s 'https://syncreport-eusvh7xq5q-uc.a.run.app/?timeoff=1'` should answer
  `401`, not a list of requests. Same for `?snapshot=1`.
- `curl -s 'https://firebasestorage.googleapis.com/v0/b/geodis-dr.firebasestorage.app/o/snapshots%2Flatest.json?alt=media'`
  should be refused once step 3 is done. If it still returns the roster, the
  rules have not taken effect.
- Sign in as a read-only account: the pages render, a banner explains why nothing
  can be changed, and there are no status dropdowns or Remove buttons.

### What is NOT affected

The Power Automate flows authenticate with `x-sync-key`, not with an account, and
none of them changed. Those are the report-email pushes (`?reqSync=1`,
`?ptoIntake=1`, `?attendanceImport=1`, `?discrepancyIntake=1`, `?payroll=1` with
`rows`, `?timesheets=1`, `?payrollRegister=1`, `?plx=1`, `?ilPto=1`) and the original `?type=beeline|crm|ends|rcended` upload.
If a flow starts failing after this change, the sync key is the thing to check —
not the accounts.

## The BranchSuite Pipeline

the Pipeline page reads and adds to the branches' BranchSuite Pipelines (see
DATA_MODEL.md, "The BranchSuite Pipeline"). The two Firebase projects share one
secret, `GEODIS_BRIDGE_KEY`: this function sends it, BranchSuite's
`geodisBridge` function checks it. It never reaches a browser.

**Order matters**: `syncReport` declares the secret, so a deploy of this function
fails until the secret exists here. Set it on both projects first.

1. Make one long random value (at least 32 characters), e.g. `openssl rand -base64 48`.
2. Set it on **both** projects, the same value:

   ```sh
   firebase functions:secrets:set GEODIS_BRIDGE_KEY --project branchsuite
   firebase functions:secrets:set GEODIS_BRIDGE_KEY --project geodis-dr
   ```

3. Deploy BranchSuite first (functions, rules, hosting), then this function.
4. In BranchSuite, a manager of each branch that staffs GEODIS opens **Setup ›
   GEODIS suite**, picks the GEODIS account, the market and each location's
   site, and saves.
5. Check: the Pipeline page lists that branch under *Connected branches*.

`BRANCHSUITE_BRIDGE_URL` (an environment variable) overrides the default
`https://us-central1-branchsuite.cloudfunctions.net/geodisBridge`.

What the page says when it is not working:

| Message | Meaning |
| --- | --- |
| *not connected yet: the GEODIS_BRIDGE_KEY secret is not set* | step 2 was not done for geodis-dr |
| *did not accept this suite's bridge key* | the two projects hold different values |
| *No branch shares its Pipeline with ...* | no branch has turned the bridge on for that market (step 4) |

## What's already verified vs. what needs your environment

Everything in `reconcile-core.js`, the Cloud Function's parsing and
recommendation logic, and the full browser page (both manual and synced
modes) has been tested against your actual Beeline and CRM exports and
reproduces the exact same counts either way. What hasn't been tested, since
it needs a live Firebase project and Power Automate environment: the actual
deployment, the security rules, the Outlook rules, and the Power Automate
HTTP call syntax for your specific connector. Those are worth a real test
run before you trust it for daily use.

## Keeping the shared core files in sync

Several core files live in two places, one at the repo root for the browser and
one inside `functions/` for the Cloud Function (Cloud Functions can't reach
outside their own folder at deploy time): `reconcile-core.js`, `reqs-core.js`,
`schedule-core.js`, `shift-key.js`, `timeoff-core.js`, `tasks-core.js`,
`contacts-core.js`, `pipeline-core.js`, `payroll-core.js`, `auth-core.js`,
`market-access-core.js`, `plx-history-core.js`, `branchsuite-core.js`.

If you change one, change both copies. To check them all at once:

```sh
for f in reconcile-core reqs-core schedule-core shift-key timeoff-core \
         tasks-core contacts-core pipeline-core payroll-core auth-core \
         market-access-core plx-history-core branchsuite-core; do
  diff -q "$f.js" "functions/$f.js" || echo "DRIFTED: $f.js"
done
```

`shift-key.js` had already drifted once this way — the browser copy gained the
connection-review logic and the deployed copy did not. Nothing broke, because
the function does not call it, which is exactly what makes this the kind of
drift you find late.
