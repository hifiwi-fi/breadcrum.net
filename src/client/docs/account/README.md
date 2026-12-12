---
title: '⚙️ Account settings'
layout: 'docs'
---

Your account page is where you manage login, security, and account details.

See the [⚙️ Account page](/account/) to manage your settings.

## What you can manage

- Username and password
- Passkeys
- Email and newsletter preferences
- Auth tokens
- Account status, timestamps, and ID

## Manage your settings

Go to your [account page](/account/) and edit the fields you need. Some settings (like auth tokens and passkeys) have their own sections for safer management.

## Username

- 1–50 characters
- Letters and numbers, with optional separators: `.`, `_`, `-`
- No spaces or trailing separators
- Must be unique

## Password

- 8–255 characters
- Confirmed before saving

## Email

- Valid email format, max 200 characters
- Must be unique
- Updates require confirmation via email
- Some addresses may be rejected if they appear undeliverable

## Data export

From [Account settings](/account/), download a versioned JSON backup of your profile, bookmarks, tags, podcast feeds, archives, and episodes.
By default it includes sensitive bookmarks and the full HTML and text of your archives.
If you exclude sensitive bookmarks, their archives, episodes, and tags not used by any included bookmark are also omitted.
The file still contains private information such as your email address, and it may contain private URLs you originally saved.
Store it securely and don't publish it or open exported archive HTML as a trusted page.

Passwords, passkeys, API and podcast feed tokens, and internal moderation and sync state are not exported.
Processing failures are marked without including internal error messages or stack traces.
Episode metadata and stored text are included, but remote audio and video files are not downloaded.
Each file links to its [JSON Schema](/api/export/schemas/v1.json) through `$schema`.
Values from database `bigint` fields are decimal strings if they exceed JavaScript's safe integer range.

For automated backups, use an [auth token](./auth-tokens/) without putting it in the URL:

```sh
curl --fail --compressed \
  --header "Authorization: Bearer $BREADCRUM_TOKEN" \
  --output breadcrum-export.json \
  'https://breadcrum.net/api/export?format=json'
```

Add `include_sensitive=false` or `include_archive_content=false` to omit those records or fields, and `pretty=true` for indented JSON.
Use `GET /api/export/meta` for counts and the estimated size of archive bodies before JSON encoding and compression.
Only one download per account can run at a time.
The server may ask you to retry shortly (`503 Service Unavailable`) when its download slots are busy.
Downloads have a two-minute limit and cannot be resumed.
If a large download is interrupted, retry without archive bodies and validate that the file is complete before relying on it as a backup.

## Sub-pages

- 🔐 [Passkeys](./passkeys/)
- 🔑 [Auth Tokens](./auth-tokens/)
