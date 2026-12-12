# Hushkeep

Hushkeep lets you share a ZIP file with a link and a passphrase. Nobody needs an account. The site and its API run together in one Node process on port 8068, and there is no build step.

## Run it locally

Use Node 24. A Node 22 release from 22.13 on also works, but it prints a notice that SQLite support is experimental.

```sh
npm ci
npm start
```

Then open http://localhost:8068. `npm run dev` restarts the server whenever server code changes. After editing anything in `public/`, refresh the browser.

## How sharing works

1. Pick a ZIP file of up to 256 MB (exactly 268435456 bytes).
2. Give it a name of up to 80 characters that no other file uses.
3. Type a passphrase of 8 to 128 characters, or leave the field empty and Hushkeep makes one for you.
4. Choose whether the file is public or private. Public is the default, and every file is locked either way.
5. Save the passphrase, then send it to your recipient along with the file link.

The app has three tabs. Share takes you through choosing, locking, and sharing a file. After you select a ZIP, the form presents the selected file, its name, the passphrase, visibility, and the submit button in that order. The result shows the file link and passphrase on separate rows. You can copy either value or copy both together. Find lets you browse public files or search by name, and choosing Unlock opens a passphrase form in place of the list. About explains how storage and privacy work. A row of three steps under the tabs shows how far along you are.

The layout adapts to phones, tablets, desktops, and enlarged text. Short screens scroll when the content needs more room. The file list shows four files per page on taller screens and three on shorter ones.

Public files show up when someone searches for part of their name. Private files only show up when someone types the whole name. Searches ignore capital letters, repeated spaces, and spaces at either end. A file link opens the unlock form for either kind of file, and the passphrase is always required.

## Storage and access

SQLite keeps each file's name, visibility, size, upload time, and encryption details. The ZIP contents are encrypted with AES 256 GCM, using a key derived from the passphrase with scrypt. Passphrases themselves are never stored. Downloads are streamed from disk. The server checks each archive's ZIP directory but never extracts it.

Uploads wait in a private staging folder while they are encrypted. Staged files are deleted after every request and again whenever the server starts. The browser sends the passphrase to the server over the deployment's HTTPS connection, so the encryption happens on the server and whoever runs the server is in control of it. They can also read file names and visibility.

To download a file, you unlock it first. The server then sets a cookie that scripts cannot read, and the download works once within five minutes. Uploads, unlock attempts, and searches are rate limited.

There are no accounts, no way to recover a passphrase, no automatic expiry, and no way for the person who shared a file to delete it. Files stay until whoever runs the server removes them. Keep your own copy of important files and their passphrases. Hushkeep does not scan archives for malware.

Two internal values still carry the project's earlier name, FileLocker: the label used to check passphrases and the data folder in `render.yaml`. Every stored upload depends on them, so they stay as they are.

## Running a server

Run a single copy of the app, attached to its persistent volume. Back up the whole data folder at once, and stop the app first so SQLite and its journal stay in step. Leave enough free disk space, because an upload briefly takes up twice its size.

## Settings

Copy `.env.example` to `.env` for local overrides. Both start scripts read `.env` when it exists.

`PORT` defaults to `8068`. The server listens on `0.0.0.0` and uses the port the hosting platform provides.

`DATA_DIR` defaults to `./data`. When it is not set, a Railway volume path takes priority over that default. The folder holds the database, the encrypted files, and uploads in progress.

Set `NODE_ENV` to `production` when deploying. `TRUST_PROXY` defaults to `0` locally. The included hosting files set it to `1` for a single trusted proxy, so change it if your setup has more than one.

## Deploy to Render

1. Push this project to a Git repository.
2. In Render, create a Blueprint and pick the repository.
3. Render reads `render.yaml`, installs the app, and starts it with `npm start`.
4. Once the health check passes, open the HTTPS address Render gives you.

The Blueprint creates one service and a 5 GB persistent disk. The disk keeps files safe across restarts and deploys. The Starter plan and the disk are both paid. The health check lives at `/api/health`.

See the [Render documentation](https://render.com/docs) for platform details.

## Deploy to Railway

`.railway/railway.ts` describes one service, a 5 GB volume mounted at `/data`, the environment variables, and a health check. Railway builds it from the Dockerfile with Node 24. Railway's infrastructure SDK is a development dependency.

1. Install the Railway CLI and run `npm ci` in this folder.
2. Run `railway login`, then `railway init` for a new project or `railway link` for an existing one.
3. Run `railway config plan` to review the service and volume.
4. Run `railway config apply` to create them.
5. Run `railway up` and choose the `hushkeep` service.
6. In the service's Networking settings, generate a public domain for port 8068.

To deploy straight from GitHub in the Railway dashboard instead, pick this repository and name the service `hushkeep`. Then link it locally and apply the infrastructure file to add the volume and settings. Railway finds the Dockerfile on its own. Open the HTTPS domain once the deploy finishes.

Don't skip the volume. Without it, uploads vanish whenever the container is replaced. See the [Railway documentation](https://docs.railway.com/) for installing the CLI and the infrastructure workflow.

## Tests

```sh
npm run check
npm test
```

The API tests cover uploads, validation, search, pagination, encryption, downloads, rate limits, and restarts. The browser tests cover sharing, copying, searching, downloading, recovering from errors, and keyboard use in Chromium and WebKit. They also check every screen at twelve sizes and with enlarged text for overlapping, clipped, or floating elements and for sideways scrolling. On screens at least 720 pixels tall, they check that nothing needs scrolling.

Install the test browsers once, then run the browser tests:

```sh
npx playwright install chromium webkit
npm run test:ui
```

The tests use temporary folders and never touch `data/`.

## Where things live

`server.js` serves the site and the API, and handles uploads and download links.

`lib/vault.js` handles the database, ZIP checks, encryption, and search.

`public/` holds the page, its styles and script, the logo, and the night sky images.

`test/` holds the API tests, the browser tests, and their helpers.

`render.yaml`, `.railway/railway.ts`, and the `Dockerfile` are the hosting setup.
