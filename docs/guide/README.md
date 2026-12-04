# Translation guide

A printable A4 guide for the people who run Soundcast at a venue: listeners, interpreters, the owner (AV lead) and the technician. It includes a listener card with QR codes to put on seats.

- `guide.html`: the guide, with `{{placeholders}}` for everything that differs by venue.
- `site.example.json`: the placeholder values. Copy it to `site.local.json` and fill in your venue's names, addresses, router references and contacts. `site.local.json` is git-ignored, because this repository is public.
- `images/`: the screenshots, with numbered callouts that match the guide's steps.

## Build the PDF

```bash
brew install qrencode               # for the listener card QR codes
node scripts/guide/build.mjs        # writes docs/guide/out/soundcast-guide.pdf
```

The build uses `site.local.json` if it exists, otherwise `site.example.json`; pass `--site <file>` and `--out <file>` to choose. It fails if a placeholder has no value, or if a page's content runs into its footer.

## After changing the studio or listener page

Retake the screenshots, then rebuild:

```bash
node scripts/guide/shoot.mjs
```

It starts this checkout on free ports with the stub transcriber, as `npm test` does, so it needs `ffmpeg` but no real model. It sets up the channels `main`, `EN/ZH` and `BM` and drives an interpreter, the owner and two phones through Chromium. If a step's control has moved, the script stops and names the callout it could not place. Update the guide's text to match, and check the pages for overflow.
