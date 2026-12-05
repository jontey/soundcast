# Translation guide

Two printable A4 PDFs for a venue:

- **The guide** for the people who run Soundcast: listeners, interpreters, the owner (AV lead) and the technician.
- **The listener card**, a single sheet with QR codes for the Wi-Fi and the listener page, to put at entrances and on seats. `scan-to-listen.pdf` places the codes side by side. `scan-to-listen-stack.pdf` places them one above the other.

- `guide.html`: the guide, with `{{placeholders}}` for everything that differs by venue.
- `sign.html`: the side-by-side listener card, with the same placeholders.
- `sign-stack.html`: the same card with the QR codes stacked.
- `fonts/`: the Chinese typeface for the card (LXGW WenKai, SIL Open Font License).
- `site.example.json`: the placeholder values. Copy it to `site.local.json` and fill in your venue's names, addresses, router references and contacts. `site.local.json` is git-ignored, because this repository is public.
- `images/`: the screenshots, with numbered callouts that match the guide's steps.

## Build the PDF

```bash
brew install qrencode               # for the listener card QR codes
node scripts/guide/build.mjs        # writes docs/guide/out/soundcast-guide.pdf, scan-to-listen.pdf and scan-to-listen-stack.pdf
```

The build uses `site.local.json` if it exists, otherwise `site.example.json`; pass `--site <file>`, `--out <file>` (the guide), `--sign-out <file>` (the side-by-side card) and `--sign-stack-out <file>` (the stacked card) to choose. It fails if a placeholder has no value, or if a page's content runs into its footer.

## After changing the studio or listener page

Retake the screenshots, then rebuild:

```bash
node scripts/guide/shoot.mjs
```

It starts this checkout on free ports with the stub transcriber, as `npm test` does, so it needs `ffmpeg` but no real model. It sets up the channels `main`, `EN/ZH` and `BM` and drives an interpreter, the owner and two phones through Chromium. If a step's control has moved, the script stops and names the callout it could not place. Update the guide's text to match, and check the pages for overflow.
