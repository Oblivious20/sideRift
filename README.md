# Riftbound Guide Builder

Build and share sideboard guides for the Riftbound trading card game.

**Live site: https://oblivious20.github.io/sideRift/**

## Features

- **Decklist builder:** paste a decklist or browse the full card library,
  filtered to what your Legend can play.
- **Matchup plans:** for each opposing Legend, list the cards to take out and
  bring in, with an optional separate plan for going second.
- **Preview:** see the finished guide with card art and themed colors.
- **Export:** save the guide as a PNG image, or print it (or save it as a PDF)
  as a clean A4 sheet.
- **Save your work:** save the guide in your browser, or export and import it
  as a JSON file to back it up or move it to another device.

## How it works

The app runs entirely in the browser; there is no backend.

- Card data comes from the
  [Riftbound card-data snapshot](https://github.com/slimtreble/Riftbound-card-data).
- Card images are loaded through [wsrv.nl](https://wsrv.nl), which makes them
  usable for PNG export.
- Champion names come from Riot's Data Dragon.

## Running locally

Requires Node.js 18 or newer.

```bash
git clone https://github.com/Oblivious20/sideRift.git
cd sideRift
npm install
npm run dev
```

Then open `http://localhost:5173`.

To make a production build in `dist/`, run:

```bash
npm run build
```

## Deployment

Every push to `master` builds the app and deploys it to GitHub Pages using
[.github/workflows/deploy.yml](.github/workflows/deploy.yml). The site updates
about a minute after the push.

To deploy your own fork, go to **Settings → Pages** and set **Source** to
**GitHub Actions**.
