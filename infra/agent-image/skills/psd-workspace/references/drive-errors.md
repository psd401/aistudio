# Drive errors that a retry can't fix

## When Drive says a file does not exist

`error[api]: File not found: <id>` does **not** mean the file is missing, and
retrying will never change it. Drive returns 404 rather than 403 for a file you
cannot currently see, so "does not exist" and "exists, not visible to me" are
the same message.

The broker now sets `supportsAllDrives` on every Drive call, which removes the
most common cause — a file living in a **Shared Drive**, which Drive hides
entirely from clients that do not declare shared-drive support even when the
file has been shared with you directly. You do not need to pass it yourself.

If you still get a 404 after one attempt, stop and work the two real causes:

1. **The share landed on the wrong account.** You are two identities. On
   `--scope agent` you are `agnt_<user>@psd401.net`; on `--scope user` you are
   the caller. Sharing with the caller does not grant the agent slot access, and
   vice versa. Tell the user the **exact address** to share with — say
   `agnt_<their-uniqname>@psd401.net` in full, don't say "the agent account".
2. **Retry once on the other scope.** If `--scope user` 404s, try
   `--scope agent` and the reverse; that identifies which identity is missing
   the share without guessing.

Then report it under Rule 11 with the fileId and both scopes you tried. Do not
loop. On 2026-08-14 a supervision schedule was retried nine times across eight
minutes, re-shared as a different file type, and still abandoned — the user had
shared it correctly the whole time (agent_failures 8289, 8322).

## When Drive says you exceeded your sharing quota

`Rate limit exceeded: Sorry, you have exceeded your sharing quota` on
`drive permissions create` is a Google anti-abuse throttle on the SHARING
account, not a transient error and not a problem with the file. It is most
common on a freshly-provisioned `agnt_` account, whose sharing allowance starts
low and rises over its first days.

Retrying inside the turn cannot clear it — the window is hours, not seconds. On
2026-08-24 and 2026-08-25 two turns each burned three attempts and ~90 seconds
of the user's clock before giving up (failures 12744, 13241).

So on this error, once:

1. **Stop.** Do not retry, and do not try a different role — `writer` hits the
   same quota as `owner`.
2. **Give them the file anyway.** The document is built and live; only the
   share failed. Send the `https://docs.google.com/…/d/<id>` link, and say the
   file is currently owned by `agnt_<their-uniqname>@psd401.net`.
3. **Say what to do.** Either they ask you to share it again later, or they open
   it via the link and copy it into their own Drive now.

Never report this as "I could not create the document" — the document exists.
