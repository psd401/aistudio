---
name: psd-image-gen
summary: Generate images, or combine up to four supplied images, with OpenAI — shared API key, district-funded.
description: Generate an image from a text prompt, change an existing image, or combine up to four images (OpenAI), and deliver it privately (a Drive file shared with the requester only). Use for image generation — "make/create/generate a picture or image", logos, illustrations, visuals.
allowed-tools: Bash(node:*)
---

# psd-image-gen

Generate an image from a prompt with OpenAI. The model is chosen for you: a fast one for a prompt alone, a more precise one when you pass `--image`. The PNG is delivered **privately** by default: it is created in your agent account's Drive and shared with the requester alone, as a writer (same path as `psd-publish-file`).

**Private by default, whatever the image shows (#2034).** Every output is private to the person who asked until they deliberately widen it. A public link is an explicit, user-confirmed exception — see **Public links** below.

**Identity.** All commands require `--user <caller-email>`. Pass the email verbatim from the `[caller: Name <email>]` header of the user turn.

## Usage

```bash
node /opt/psd-skills/psd-image-gen/generate.js \
  --user <email> \
  --prompt "<image description>" \
  [--image <path-to-reference-image>]... \
  [--size square | portrait | landscape | letter | slide | banner | <W>x<H> | auto] \
  [--quality low | medium | high | auto] \
  [--background opaque | transparent | auto] \
  [--name "<Drive file name>"] \
  [--to drive | file | public] [--out <path.png>] [--public-confirmed]
```

- `--to drive` (default) — private Drive file shared with the requester only.
- `--to file --out <path.png>` — write the PNG locally and upload nothing, to embed it in something else you are building (a deck, a PDF, an Atrium page).
- `--to public --public-confirmed` — unsigned public link; see **Public links**.

Returns JSON (default): `{ "url": "<Drive link>", "driveFileId": "...", "fileName": "Image 2026-11-11 0605.png", "sharing": "private-shared-with-caller", "sharedWith": "<caller>", "expires": "never", "model": "gpt-image-2.5-flare", "prompt": "...", "size": "...", "mode": "generate"|"edit" }`.

## Public links (opt-in, user-confirmed)

Only make a public image when the user asks for one **and** confirms after you tell them, in plain words, that **anyone who gets the link can open it without signing in, for 30 days**. Then pass `--to public --public-confirmed`. `--to public` alone returns `public_needs_confirmation` and generates nothing. Never add `--public-confirmed` on your own judgment or because the image "looks harmless" — it asserts the user said yes in this conversation. "Share it with X" is **not** a request for a public link: deliver privately and share the Drive file with the named people (psd-workspace).

### With reference images (logo, photo, layout, an earlier result)

When the user asks for a flyer / header / social card that must include a PSD logo or other supplied artwork, fetch the asset first (typically via `psd-brand-guidelines`) and pass its local path with `--image`, so the model works from the real artwork instead of inventing a similar one. Repeat `--image` to combine up to four, and say in the prompt what each one is, by number.

```bash
node /opt/psd-skills/psd-image-gen/generate.js \
  --user <email> \
  --image /home/node/workspace/brand/psd-logo.png \
  --image /home/node/.openclaw/attachments/garden.jpg \
  --size banner \
  --prompt "Newsletter header. Image 1 is the logo: keep it unchanged, top left. Image 2 is the background photo. Leave space for a date on the right."
```

Accepted reference-image formats: `.png`, `.jpg`/`.jpeg`, `.webp`, `.gif`. Max 8 MB for all of them together.

**Changing an image you already made** ("same one, but change the date"): pass that image with `--image` and describe only the change, ending with "keep everything else the same". Do not start again from the original prompt. If the file is no longer in the workspace, download it from the Drive link you gave the user (psd-workspace).

## Required Reply Format

After this skill returns a 2xx result with a `url`, your **next chat message MUST be the bare `url` value on a line by itself**.

- ✅ Correct:
  ```
  Here you go (a private file in your Drive):
  https://drive.google.com/file/d/<id>/view
  ```
- ❌ Wrong: Describing the image's contents/layers/composition in prose without pasting the URL. The user cannot see the tool result. If the URL is not in your chat reply, the user got nothing.
- ❌ Wrong: Wrapping the URL in `[label](url)` or `**bold**` — Google Chat's renderer corrupts these for long S3 URLs. Bare URL only.
- ❌ Wrong: Re-generating, "fixing," presigning, or re-publishing the returned URL to make it public. Do not touch it.

You may add one short sentence of context above or below the URL line ("Here's the infographic.") but the URL line itself is non-negotiable.

## Prompting Guidance

- Be specific about subject, composition, lighting, style.
- Put exact wording in quotes and add "no other text". Then check the spelling in the result.
- Pick `--size` from what it is for: `letter` for a printed flyer, `slide` for 16:9, `banner` for a 3:1 header, `square` for a social post or icon. Use `auto` only when the shape doesn't matter.
- Default `quality` is `auto`. Use `high` for hero imagery; `low` for thumbnails / iterative drafts to save spend.

## Cost Note

Images are priced per output token, so larger sizes and higher quality cost more. The shared key bills the district. Prefer fewer high-quality generations over many drafts. If the user iterates rapidly, suggest finalizing the prompt before re-generating.

## Permission Model

This skill enforces the `skill.image-gen` capability at invocation time. The capability is granted via roles in the AI Studio `capabilities` / `role_capabilities` tables (renamed from `tools` / `role_tools` by epic #922 / issue #923; the legacy tables were dropped in migration 084). Migration 075 seeds the capability and grants it to the `administrator` and `staff` roles.

**Catalog visibility caveat.** OpenClaw loads skills statically at container startup, so the skill *appears* in `tools.catalog` for all users. Users without the capability who try to invoke it receive `forbidden_capability` and the call refuses before any OpenAI traffic is sent. Catalog-level filtering (so the skill is invisible to ungranted users) is a planned follow-up once OpenClaw exposes a per-session catalog hook.

## Errors

- **`forbidden_capability`** — caller lacks `skill.image-gen` capability. The skill refuses without spending any OpenAI quota. Tell the user to ask an administrator to grant it via `/admin/roles`.
- **`shared_key_missing`** — the shared OpenAI key has not been bootstrapped. Tell the user to ask an administrator to provision `psd-agent-creds/{env}/shared/openai_api_key` from the AI Studio settings table value.
- **`upstream_error`** — OpenAI returned non-2xx. Surface the status and a brief message; do not retry automatically.
- **`public_needs_confirmation`** — `--to public` without `--public-confirmed`. Nothing was generated. Deliver privately (omit `--to public`), or ask the user and only on their yes re-run with both flags.
- **`account_not_ready`** — your Google account is still being created, so nothing was delivered. Tell the user that first-time setup can take 30 to 60 minutes, that there is nothing for them to do, and to ask again after that. Do not retry in this turn or fall back to a public link.
- **`share_failed` / `create_failed`** — the Drive delivery failed; nothing became public. Retry once; do not fall back to a public link.

## Operational Notes

- Always uses the fixed `openai-image` operation broker. The OpenAI key stays in the trusted web tier and is never returned to the model process.
- Delivers through the owner-bound broker: by default `deliver-to-drive` (a file in the agent account's Drive, shared with the caller alone); only `--to public --public-confirmed` publishes to the unsigned `public-images/` prefix, whose objects the `expire-public-artifacts` lifecycle rule deletes **30 days** after they are written.
- Private Drive delivery replaced the old default (#2034). Unsigned public links were adopted in #934 only because presigned URLs signed with AgentCore's STS session credentials failed intermittently in chat clients — a transport workaround, never a privacy decision. Drive links avoid that problem without being public.
