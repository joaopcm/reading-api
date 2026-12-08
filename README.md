# reading-api

what I'm reading on my Kindle, as an API. jopcmelo.com asks it for the current book.

I upload an EPUB, the service emails it to my Kindle through Resend, and every 10 minutes it asks Amazon how far I am. Amazon has no public API for this, so the service registers itself as a device on my account, the same way the Kindle apps do, and reads the "furthest page read" position the Kindle syncs.

Amazon never says how long a book is, so the percentage comes from the EPUB: `position / (0.968 × body HTML bytes)`. the 0.968 is one measurement on _Silo_: Amazon said 38,513 where the EPUB had 39,780 bytes of body HTML. once a book is marked as read on the Kindle, it's 100%. I checked it end to end on 2026-12-08, with _Silo_ sent through the service: the Kindle said 3%, `GET /current` said 3.36%.

`GET /current` answers in 0.24 ms (p50 of 20 `curl` calls from the Coolify host, 0.47 ms at worst).

the design doc lives in the site's repo, which is private.

## env

| variable         | what it is                                                             |
| ---------------- | ---------------------------------------------------------------------- |
| `READ_KEY`       | key for `/current` and `/cover`, 32+ characters. the site has this one |
| `ADMIN_KEY`      | key for uploads, edits and `/status`, 32+ characters                   |
| `RESEND_API_KEY` | a sending-only Resend key                                              |
| `KINDLE_EMAIL`   | the Kindle's `@kindle.com` address                                     |
| `REPLY_TO`       | where replies to the Kindle emails go                                  |
| `ALERT_EMAIL`    | who hears about it when Amazon rejects the login                       |
| `FROM_EMAIL`     | defaults to `kindle@mail.jopcmelo.com`                                 |
| `PORT`           | defaults to `3000`                                                     |
| `DATA_DIR`       | defaults to `/data`. the database and the EPUBs live here              |

## running it on Coolify

1. new resource from this repo, Dockerfile build
2. persistent volume at `/data`. skip it and the first redeploy starts from an empty database: the Dockerfile's `VOLUME` gives every container a fresh anonymous volume, so the device registration and the books stay behind with the old one
3. the env vars above
4. domain `http://reading-api.jopcmelo.dev`, served by the homelab's Cloudflare tunnel to `http://localhost:80` with that Host header. it stays `http://` because Cloudflare already does HTTPS, and an HTTPS redirect here would loop through the tunnel

then register the device once, from the container's terminal:

```sh
bun src/register.ts start
```

open the link it prints and sign in to Amazon. you land on a "page not found" at `amazon.com/ap/maplanding`, which is expected. copy that whole address and run:

```sh
bun src/register.ts finish '<the address>'
```

it shows up as `reading-api homelab` under devices in "manage your content". the Kindle only accepts email from approved senders, so `kindle@mail.jopcmelo.com` has to be on that list too (preferences, personal document settings).

## API

everything takes `Authorization: Bearer <key>`.

| route                 | key   | returns                                                                                                   |
| --------------------- | ----- | --------------------------------------------------------------------------------------------------------- |
| `GET /current`        | read  | `{ title, author, percentage, lastReadAt, coverVersion, spineColor }`, or `204` when nothing's been read  |
| `GET /cover/:version` | read  | the cover, a 240px JPEG, cached for good                                                                  |
| `POST /books`         | admin | multipart: `file`, and optionally `title`, `author`, `private=true\|false`. emails the book to the Kindle |
| `PATCH /books/:id`    | admin | JSON `{ title?, author?, private? }`                                                                      |
| `GET /status`         | admin | Amazon login state, last poll, book count                                                                 |
| `GET /health`         | none  | `ok`                                                                                                      |

```sh
curl -H "Authorization: Bearer $ADMIN_KEY" -F file=@silo.epub http://reading-api:3000/books
```

a few things worth knowing:

- Amazon names the document after the file, so the service sends `Title - Author.epub` and uses that name to find it again. uploading the same title and author again replaces a send Amazon never listed, and gets a `409` once Amazon has the first copy
- the cover is the EPUB's own, then Open Library, then Google Books
- "last read" is when the service first saw the position move, so it's off by up to 10 minutes
- files over 29,000,000 bytes get a `413`. Resend's limit is 40 MB after Base64
- if Amazon rejects the login, or every poll fails for 24 hours, `ALERT_EMAIL` gets one email, and another when it's back. `/current` keeps answering with the last book it knew
- private books never have their title looked up on Open Library or Google Books

## development

```sh
bun install
bun test
bun run typecheck
bun run lint
```
