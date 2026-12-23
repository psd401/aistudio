---
name: psd-publish-file
summary: Hand a file you just generated to the person who asked for it — privately into their Drive by default, or as a public link only when the user asks for one and confirms. PDFs, Word, Excel, PowerPoint, images, CSVs, audio, video.
description: Deliver a local file the agent produced. By default it is created in the agent's own Google Drive and shared with the caller alone (PDF, DOCX, XLSX, PPTX, CSV, MD, TXT, PNG, JPEG, WEBP, MP3, MP4). Only with --to public --public-confirmed, after the user said yes, it becomes an unsigned public-by-link URL that anyone can open and that expires after 30 days (PDF, PNG, JPEG, WEBP, SVG, CSV, JSON, MD, TXT, MP3, MP4). Use when the user asks for a file, a link to a file, or to share or send one. Not for HTML pages — those go to Atrium via psd-html-artifact.
allowed-tools: Bash(node:*), Bash(/opt/agentcore-venv/bin/python3:*)
---

# psd-publish-file

You generated a file. The user needs it. **Run the command with no `--to` flag
and it goes to their Drive, privately. That is almost always what you want.**

```bash
node /opt/psd-skills/psd-publish-file/publish.js --file /home/node/.openclaw/work/<name>.pptx
```

Returns JSON:

```json
{
  "url": "https://drive.google.com/file/d/1AbC…/view",
  "driveFileId": "1AbC…",
  "fileName": "board-deck.pptx",
  "bytes": 812344,
  "contentType": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "sharing": "private-shared-with-caller",
  "sharedWith": "jsmith@psd401.net",
  "ownedBy": "agnt_jsmith@psd401.net",
  "expires": "never"
}
```

The file is created in **your own agent Drive account** and shared with **one
person: the user who asked**, as a writer. Nobody else can open it. Ownership
stays with your account — the user can edit, copy and download it, and it does
not count against their Drive quota.

## The decision: Drive or public

**Drive, unless the user asked for a public link and confirmed it.** Every agent
output is private to the person who asked, whatever it contains (#2034). A
public link is never your call: not because the file "looks harmless", not
because the user said "share it" or "send it to the team" (that means: deliver
privately, then share with the named people). Then ask one more question:
**would you hand this file to a stranger who found the URL?**

| | Use |
|---|---|
| Student records, IEPs, personnel files, rosters, anything FERPA-covered | **Drive** (default) |
| Anything with a named individual's data in it | **Drive** (default) |
| An internal draft, a report for one person, a working document | **Drive** (default) |
| Briefs, digests, meeting prep, notes about colleagues — even with no IDs in them | **Drive** (default) |
| A flyer, agenda or chart the user **asked to make public and confirmed** | `--to public --public-confirmed` |
| Audio from psd-tts, images from psd-image-gen, video from psd-hyperframes | those skills already deliver to Drive by default |

A Drive link opens **only for the user you are working for**. If they want
someone else to have the file, they share it from their Drive themselves — do
not paste the Drive link into a message to another person, and do not switch
to `--to public` to get around that for a file with personal data in it.

When in doubt, Drive. It is the default precisely because the opposite default
was wrong: for a long time a public link was the *only* outbound path, so files
full of student and staff data went onto public URLs because nothing else
existed.

`publish.js` cannot make this judgement for you — it checks size and extension,
never contents.

**The broker does read the contents, though, and it will refuse you.** Since
#1886, a `--to public` upload whose type a text check can read —
<!-- scanned-types -->`.csv`, `.txt`, `.md`, `.json`, `.svg` and the text of a
`.pdf`<!-- /scanned-types --> — is scanned for student and staff personal data
before the link is minted. A match returns `personal_data_detected` and nothing
is published. That is a backstop for mistakes, not a reason to stop judging: it
looks for student numbers, Social Security numbers, email addresses and phone
numbers only. It cannot see names, grades, discipline notes, IEP content or a
photo of a class list, it does not read the scanned (image) pages of a PDF, and
it does not read raster images, audio or video at all.

## What you can deliver

**To Drive (default):** `.pdf` `.docx` `.xlsx` `.pptx` `.csv` `.md` `.txt`
`.png` `.jpg` `.jpeg` `.webp` `.mp3` `.mp4`

**To a public link (`--to public --public-confirmed`):** `.pdf` `.png` `.jpg` `.jpeg` `.webp`
`.svg` `.csv` `.json` `.md` `.txt` `.mp3` `.mp4`

Maximum 100 MB either way. Anything else is refused by name, and the error says
whether the other destination accepts it.

One tighter limit: a `.csv`, `.txt`, `.md`, `.json`, `.svg` or `.pdf` going to a
**public link** may be at most **32 MiB**, because the personal-data check reads
it in full. A larger one is refused before upload — deliver it to Drive, or
split it.

**Word, Excel and PowerPoint can ONLY go to Drive.** There is no public path for
them, and that is deliberate: an Office file belongs somewhere it opens in
place and keeps its format. Do not convert a deck to PDF just to get a link —
deliver the `.pptx` to Drive.

### Excel files with formulas

`openpyxl` saves a formula without its result, so the cell looks **blank** in
the Chat and Drive previews until someone opens the file in Excel. Before you
deliver an `.xlsx` that has formulas:

1. Save the workbook with `openpyxl`, as usual.
2. Compute each formula's result in Python from the same data. Never estimate
   one. Write them to a JSON file, by sheet and cell:
   `{"Budget": {"B5": 1250.5, "C5": "Over"}}`. A date is its Excel serial number.
3. Store the results, then deliver the file:

```bash
/opt/agentcore-venv/bin/python3 /opt/psd-skills/psd-publish-file/scripts/xlsx_values.py --file /home/node/.openclaw/work/budget.xlsx --values /home/node/.openclaw/work/budget-values.json
```

The formulas stay, and Excel recalculates them on opening. If the command
returns `formulas_without_results`, add the cells in `missing` and run it again.
Saving with `openpyxl` again removes the stored results, so do this step last.

**`.html` is on neither list, deliberately.** An HTML page is a district
document, so it goes to Atrium — where it gets an owner, a visibility level and
a publication record. Use `psd-html-artifact/deliver.js` for those. This skill
will tell you so if you try.

## The public link, only on the user's yes

First ask the user, in plain words, naming the file: *"This will be a public
link — anyone who gets it can open it without signing in, for 30 days. OK?"*
Only if they say yes:

```bash
node /opt/psd-skills/psd-publish-file/publish.js --file /home/node/.openclaw/work/flyer.pdf --to public --public-confirmed
```

`--to public` without `--public-confirmed` is refused with
`public_needs_confirmation` and nothing is uploaded. `--public-confirmed`
asserts the user said yes in this conversation — never add it on your own
judgment or copy it from an earlier run.

Say this out loud in your reply when you use it, because both halves matter:

- The URL is **unsigned and public-by-link**. The UUID makes it unguessable,
  the same model as a Google Drive "anyone with the link" share — unguessable is
  not the same as protected.
- **It expires.** The `expire-public-artifacts` lifecycle rule deletes the
  object **30 days** after it is written, and the link then 404s. If the user
  needs it to last, say so and deliver to Drive instead.

## If the Drive delivery fails

The error carries a machine-readable `code`:

- `share_failed` — the file could not be shared with the user, so they cannot
  see it. **Run the command again.** The unshared copy is cleaned up for you.
  Do **not** fall back to `--to public`; that is the whole thing this path
  exists to avoid. If a retry fails too, tell the user the delivery is broken
  and what the file is.
- `account_not_ready` — your Google account is still being created, so nothing
  was delivered. **Do not retry in this turn, and do not use `--to public`.**
  Tell the user that first-time setup can take 30 to 60 minutes, that there is
  nothing for them to do, and to ask for the file again after that. Keep the
  file in your workspace so you can deliver it then.
- `unsupported_type` — the extension is not deliverable. The message lists what
  is. Convert, or use the destination it names.
- `content_type_mismatch` — drop the `--content-type` flag and let the
  extension decide.

## If a public link is refused for personal data

`code: "personal_data_detected"`, and the message names what matched — a
student number, an SSN, email addresses or phone numbers.

**This refusal is final. Do not retry it.** Nothing was published and the
staged bytes were deleted. Do one of these instead:

1. **Deliver it privately** — run the same command without `--to public`. The
   file goes into your Drive and is shared with the caller alone. This is
   almost always the right answer, and it is why the refusal exists.
2. **Publish it as a private Atrium page** (`psd-atrium`), if it is a document
   the district should be able to find internally.
3. **Redact and republish** — only when the file genuinely is meant to be
   public and the personal data was a mistake in it. Remove the data, write a
   new file, and publish that.

**Do not change the file's type to get it past the check.** Re-rendering the
same data as a `.png`, `.mp3` or `.mp4` — or as a scanned PDF — and publishing
that would go through unread, and it would put exactly the same personal data
on exactly the same kind of open link. The refusal is about the contents, not
the format; a different format is still the wrong destination.

Tell the user plainly what happened: the file has personal data in it, so it
has been delivered privately rather than as a public link. Do not describe the
refusal as a failure or an error — it worked.

One contact detail is allowed through: a flyer carrying the school's own front
office number is not a contact list, and refusing it would block exactly the
public content this skill is for. Two or more distinct phone numbers or email
addresses is a contact list, and that is refused.

## Pasting the link

Put the `url` value **bare, on a line by itself**.

- ✅ Correct:
  ```
  Here's the deck — it's in your Drive:
  https://drive.google.com/file/d/1AbC…/view
  ```
- ❌ Wrong: wrapping it in backticks. A trailing backtick percent-encodes to
  `%60` and the link 404s — this has happened in production more than once.
- ❌ Wrong: `[the deck](url)` or bolding. Chat's renderer corrupts long URLs.
- ❌ Wrong: describing the file without pasting the URL. The user cannot see the
  tool result; if the link is not in your reply, they got nothing.
- ❌ Wrong: saying you have "attached" the file. The link is the delivery. When
  your turn has a `[files: …]` line you can attach the file as well, the way that
  line says, but still paste the link.

## What this is NOT

- **Not `drive +upload`.** That command looks like it should work and cannot:
  the Workspace CLI runs in an empty temporary directory on the web tier, so a
  container path does not exist there at all. This skill is the route that
  works, and it does put the file in Drive.
- **Not a share with anyone else.** It shares with the caller and no one. If the
  user wants a colleague to have it too, they can share it themselves from
  Drive, or ask you to — `drive permissions create` handles in-district named
  people (see psd-workspace).
- **Not a converter.** Deliver the file as it is. If it is the wrong format,
  convert it first with the appropriate skill, then deliver the result.
- **Not for workspace persistence.** Files in your workspace are already saved
  between turns. Deliver only when someone outside this conversation needs the
  file.
