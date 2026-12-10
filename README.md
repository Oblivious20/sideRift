## Prerequisites

- Node.js (v14 or higher)
- npm (comes with Node.js)

## Installation

1. Navigate to the project directory:
   ```bash
   cd sideRift
   ```

2. Install all dependencies:
   ```bash
   npm install
   ```
## Running the Application

The app runs entirely in the browser — no backend needed. It loads card data
from the [Riftbound card-data snapshot](https://github.com/slimtreble/Riftbound-card-data)
and card images through [wsrv.nl](https://wsrv.nl).

```bash
npm run dev
```
The app will run on `http://localhost:5173`.

## Live site

Every push to `master` builds the app and deploys it to GitHub Pages via
`.github/workflows/deploy.yml`. To set it up on a new fork, go to
**Settings → Pages** and set **Source** to **GitHub Actions**.
