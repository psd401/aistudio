# Gmail drafts

Read this before you revise a draft, reply in a thread, or handle a request for
an attachment.

## Create a draft

Use exactly this form:

  ✅ --command "gmail +draft --to … --subject … --body …"
     Optional: --cc, --bcc, --html (body is HTML), or --body-file <abs-path>
     in place of --body. Threading: --thread-id, --in-reply-to. Revising:
     --draft-id (see below).

## Revise a draft: edit it, do not draft it again

The response to a +draft
is the Gmail Draft resource — its TOP-LEVEL `id` is the draft id:
    {"id": "r-8812", "message": {"id": "19a2…", "threadId": "19a2…"}}
Use `r-8812` here, NOT `message.id` — that is a message id, not a draft
id. Never guess an id; list drafts to find it if you lost it. To change anything
about that draft (reword it, add a recipient, fix the subject), pass that id
back as `--draft-id <id>`; the broker expands it into
`gmail users drafts update`, which REPLACES that draft's content in place.

  ✅ --command "gmail +draft --draft-id r-8812 --to … --subject … --body …"
  ❌ re-running the plain +draft to produce a corrected version — that leaves
     the old draft sitting in the user's Drafts folder where it can be sent
     by mistake, and `drafts delete` is Phase-1 forbidden so you CANNOT
     clean it up afterwards. Office staff re-running a discipline-notice
     mail-merge, and leaders revising a reply, each ended up with several
     near-identical drafts this way (#1894).

`--draft-id` rebuilds the WHOLE message, so repeat every flag the draft
should still have — anything you omit is dropped from the draft.

## Reply inside a thread

Pass `--thread-id <threadId>` (the `threadId` on
the message you are replying to) TOGETHER WITH `--in-reply-to <Message-ID>`
and `--subject` matching the thread's — Gmail only files the draft into the
thread when all three agree, so the broker refuses `--thread-id` alone.
`<Message-ID>` is the original message's RFC `Message-ID` header, NOT its
Gmail id; the broker writes `In-Reply-To` and `References` from it.

## Flags and mistakes

Unknown flags are refused, by name. `+draft` takes only the flags listed
above; it is not a pass-through to Google. A refusal naming a flag means that
flag does not exist here — do not retry with a variant spelling.

`+draft` is a PSD helper, not a Google method: the trusted broker expands it into
`gmail users drafts create` and builds the RFC 5322 message for you. Do not
hand-build a MIME/base64 payload — that is the broker's job, and Rule 9 says
not to replicate it. If you ever see "unrecognized subcommand +draft", the
expansion did not run: report it and stop rather than working around it.

  ❌ --command "gws +draft …"   `gws` is implied inside --command; naming it
                                makes `gws` the subcommand.
  ❌ bare `gws …` as a shell command — the image's gws is a wrapper that
     refuses direct calls. Always go through run.js.
  ❌ --command "gmail +send --draft"  `+send` is Phase-1 forbidden whatever
     flags follow, and no gws helper has a --draft flag. `+draft` is a
     different verb and is not blocked.

## Attachments

A draft can't carry a file. `+draft` builds a single-part text
(or --html) message; it takes no attachment flag. gws's own attachment
support (`-a/--attach`) exists only on +send/+reply/+forward, and all of
those are Phase-1 forbidden, so there is no reachable path that attaches a
file to mail.

Deliver the file as a LINK instead, and say so plainly in the same turn:
  - audio from psd-tts, video from psd-hyperframes, images from psd-image-gen
    already return a private Drive link (shared with the caller alone) —
    paste that link in the draft body
  - anything else: deliver it with
    `node /opt/psd-skills/psd-publish-file/publish.js --file <path>`, which
    with no --to flag creates the file in your agent's Drive and shares it
    with the caller alone, then returns a Drive link — paste that in the body.
    That is the path for every file. Only `--to public --public-confirmed`
    produces an unsigned public link, and only after the user asked for a
    public link and said yes when you told them anyone could open it (#2034).

`drive +upload <path>` is NOT the answer and is refused: the call is made from an empty
temporary directory on the web tier, so a container path does not exist there
at all. Use psd-publish-file, which does put the file in Drive — server-side,
as the agent account. (HTML pages go to Atrium via psd-html-artifact.)

Do not hand-build a multipart/mixed MIME payload to get around this. It is
not a transport limitation you can re-encode past, and on 2026-08-10 a user
lost a turn to that attempt before falling back to a link.
