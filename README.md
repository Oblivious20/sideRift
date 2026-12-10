# SideRift

Build and share sideboard guides for Riftbound.

**Live site: https://oblivious20.github.io/sideRift/**

## Features

- **Decklist builder:** import a deck code from
  [Piltover Archive](https://piltoverarchive.com), paste a text decklist, or
  browse the full card library, filtered to what your Legend can play.
- **Matchup plans:** for each match up, list the cards to take out and
  bring in, with an optional separate plan for going second.
- **Preview:** see the finished sideboard cheatsheet with card art and themed colors.
- **Export:** save the sideboard cheatsheet as a PNG image, or print it (or save it as a PDF)
  as a clean A4 sheet.
- **Save your work:** keep several guides, autosaved in your browser. Sign in
  with Discord to save them to your account and use them on any device, or
  export and import a guide as a JSON file.

## How it works

The app runs in the browser and is hosted as a static site.

- Optional Discord sign-in and cloud saves use [Supabase](https://supabase.com).
  See [SETUP-CLOUD.md](SETUP-CLOUD.md) to set it up.
- Deck codes use Piltover Archive's
  [deck code library](https://github.com/Piltover-Archive/RiftboundDeckCodes).
- Card data comes from the [RiftHunt API](https://rifthunt.com/api/) bulk export
  of Riot's official card data (all sets, including Radiance).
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
