/**
 * Riftbound Guide Builder — Proxy Server
 *
 * Uses the maintained Riftbound card-data JSON snapshot.
 * No RiftCodex API dependency.
 *
 * SETUP:
 *   npm install express node-fetch cors
 *
 * RUN:
 *   npm run server
 */

const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");

const PORT = 3001;

// Maintained Riftbound card database
const DATA_URL =
  "https://raw.githubusercontent.com/slimtreble/Riftbound-card-data/main/cards.json";

const LOCAL_CACHE_FILE = path.join(
  __dirname,
  "riftbound-cards-cache.json"
);

const CACHE_TIME = 60 * 60 * 1000; // 1 hour

const app = express();

app.use(cors());
app.use(express.json());

let _fetch = null;

// In-memory cache
let cardsCache = null;
let cardsCacheTime = 0;

// Prevent duplicate simultaneous downloads
let loadingPromise = null;


// -----------------------------------------------------
// FETCH
// -----------------------------------------------------

async function getFetch() {
  if (!_fetch) {
    _fetch = (await import("node-fetch")).default;
  }

  return _fetch;
}


// -----------------------------------------------------
// HELPERS
// -----------------------------------------------------

function toNumber(value) {
  if (
    value === null ||
    value === undefined ||
    value === ""
  ) {
    return null;
  }

  const n = Number(value);

  return Number.isFinite(n)
    ? n
    : value;
}


// -----------------------------------------------------
// CARD PARSER
// -----------------------------------------------------

function parseCard(raw) {
  return {
    id: raw.id || "",

    name: raw.name || "",

    cleanName:
      raw.cleanName ||
      raw.name ||
      "",

    publicCode:
      raw.publicCode ||
      raw.code ||
      "",

    collectorNumber:
      raw.collectorNumber ?? null,

    setId:
      raw.set ||
      "",

    setLabel:
      raw.setName ||
      raw.set ||
      "",

    type:
      raw.type ||
      "",

    supertype:
      raw.supertype ||
      null,

    rarity:
      raw.rarity ||
      "",

    domain:
      Array.isArray(raw.domains)
        ? raw.domains
        : [],

    energy:
      toNumber(raw.energy),

    might:
      toNumber(raw.might),

    power:
      toNumber(raw.power),

    imageUrl:
      raw.imageUrl ||
      null,

    artist:
      raw.illustrator ||
      "",

    altArt:
      raw.isAltArt === true,

    signature:
      raw.isSigned === true,

    variant:
      raw.isVariant === true,

    orientation:
      raw.orientation ||
      "portrait",

    text:
      raw.text ||
      "",

    textHtml:
      raw.textHtml ||
      "",
  };
}


// -----------------------------------------------------
// DEDUPLICATE
// -----------------------------------------------------

function deduplicateCards(rawCards) {
  const seen = new Map();

  for (const raw of rawCards) {
    if (!raw.name) continue;

    const key = raw.name
      .trim()
      .toLowerCase();

    const existing = seen.get(key);

    if (!existing) {
      seen.set(key, raw);
      continue;
    }

    // Score each version.
    // Lower is better.
    function score(card) {
      let value = 0;

      if (card.isAltArt) value += 10;
      if (card.isSigned) value += 10;
      if (card.isVariant) value += 5;

      return value;
    }

    if (score(raw) < score(existing)) {
      seen.set(key, raw);
    }
  }

  return [...seen.values()];
}


// -----------------------------------------------------
// LOAD FROM LOCAL FALLBACK
// -----------------------------------------------------

async function loadLocalCache() {
  try {
    if (!fs.existsSync(LOCAL_CACHE_FILE)) {
      return null;
    }

    console.log(
      "[cards] loading local fallback cache..."
    );

    const content =
      await fs.promises.readFile(
        LOCAL_CACHE_FILE,
        "utf8"
      );

    const data =
      JSON.parse(content);

    if (!Array.isArray(data)) {
      return null;
    }

    console.log(
      `[cards] loaded ${data.length} cards from local cache`
    );

    return data;
  } catch (err) {
    console.error(
      "[cards] local cache error:",
      err.message
    );

    return null;
  }
}


// -----------------------------------------------------
// DOWNLOAD CARDS
// -----------------------------------------------------

async function downloadCards() {
  const fetch =
    await getFetch();

  const controller =
    new AbortController();

  const timeout =
    setTimeout(() => {
      controller.abort();
    }, 30000);

  try {
    console.log("");
    console.log("[cards] downloading card database...");
    console.log(`[cards] ${DATA_URL}`);

    const response =
      await fetch(DATA_URL, {
        headers: {
          Accept: "application/json",
          "User-Agent":
            "Riftbound-Guide-Builder/1.0",
        },

        signal:
          controller.signal,
      });

    if (!response.ok) {
      throw new Error(
        `${response.status} ${response.statusText}`
      );
    }

    const data =
      await response.json();

    if (!Array.isArray(data)) {
      throw new Error(
        "Card database returned invalid data"
      );
    }

    console.log(
      `[cards] downloaded ${data.length} raw cards`
    );

    // Save local fallback
    try {
      await fs.promises.writeFile(
        LOCAL_CACHE_FILE,
        JSON.stringify(data),
        "utf8"
      );

      console.log(
        "[cards] local fallback saved"
      );
    } catch (err) {
      console.warn(
        "[cards] could not save local cache:",
        err.message
      );
    }

    return data;
  } finally {
    clearTimeout(timeout);
  }
}


// -----------------------------------------------------
// LOAD CARD DATABASE
// -----------------------------------------------------

async function loadCards() {
  // Memory cache
  if (
    cardsCache &&
    Date.now() - cardsCacheTime < CACHE_TIME
  ) {
    return cardsCache;
  }

  // Important:
  // if React requests /api/cards twice at once,
  // both requests use the SAME loading promise.
  if (loadingPromise) {
    console.log(
      "[cards] already loading — sharing request"
    );

    return loadingPromise;
  }

  loadingPromise = (async () => {
    let rawCards;

    try {
      rawCards =
        await downloadCards();
    } catch (err) {
      console.error(
        "[cards] download failed:",
        err.message
      );

      console.log(
        "[cards] trying local fallback..."
      );

      rawCards =
        await loadLocalCache();

      if (!rawCards) {
        throw new Error(
          `Unable to load card database: ${err.message}`
        );
      }
    }

    const unique =
      deduplicateCards(rawCards);

    const cards =
      unique.map(parseCard);

    console.log(
      `[cards] ${rawCards.length} raw cards`
    );

    console.log(
      `[cards] ${cards.length} unique cards`
    );

    console.log("");

    cardsCache = cards;
    cardsCacheTime = Date.now();

    return cards;
  })();

  try {
    return await loadingPromise;
  } finally {
    loadingPromise = null;
  }
}


// -----------------------------------------------------
// HEALTH CHECK
// -----------------------------------------------------

app.get("/", (req, res) => {
  res.json({
    ok: true,

    service:
      "Riftbound Guide Builder Proxy",

    source:
      "Riftbound-card-data",
  });
});


// -----------------------------------------------------
// GET /api/cards
// -----------------------------------------------------

app.get("/api/cards", async (req, res) => {
  try {
    const cards =
      await loadCards();

    return res.json({
      cards,
      total: cards.length,
    });
  } catch (err) {
    console.error(
      "[error] /api/cards:",
      err.message
    );

    return res.status(500).json({
      error:
        "Unable to load Riftbound cards",

      detail:
        err.message,
    });
  }
});


// -----------------------------------------------------
// GET /api/search?q=draven
// -----------------------------------------------------

app.get("/api/search", async (req, res) => {
  try {
    const q =
      String(
        req.query.q || ""
      )
        .trim()
        .toLowerCase();

    if (!q) {
      return res.json({
        cards: [],
        total: 0,
      });
    }

    const cards =
      await loadCards();

    const results =
      cards
        .filter((card) => {
          const name =
            card.name.toLowerCase();

          const cleanName =
            card.cleanName.toLowerCase();

          const code =
            card.publicCode.toLowerCase();

          return (
            name.includes(q) ||
            cleanName.includes(q) ||
            code.includes(q)
          );
        })
        .sort((a, b) => {
          const aName =
            a.name.toLowerCase();

          const bName =
            b.name.toLowerCase();

          // Exact matches first
          if (aName === q) return -1;
          if (bName === q) return 1;

          // Starts-with matches next
          const aStarts =
            aName.startsWith(q);

          const bStarts =
            bName.startsWith(q);

          if (aStarts && !bStarts) {
            return -1;
          }

          if (!aStarts && bStarts) {
            return 1;
          }

          return aName.localeCompare(
            bName
          );
        });

    return res.json({
      cards: results,
      total: results.length,
    });
  } catch (err) {
    console.error(
      "[error] /api/search:",
      err.message
    );

    return res.status(500).json({
      error:
        "Search failed",

      detail:
        err.message,
    });
  }
});


// -----------------------------------------------------
// DEBUG
// -----------------------------------------------------

app.get("/api/debug", async (req, res) => {
  try {
    const cards =
      await loadCards();

    return res.json({
      ok: true,

      source:
        DATA_URL,

      total:
        cards.length,

      cacheAgeSeconds:
        cardsCacheTime
          ? Math.round(
              (Date.now() -
                cardsCacheTime) /
                1000
            )
          : null,

      sample:
        cards.slice(0, 3),
    });
  } catch (err) {
    return res.status(500).json({
      error:
        err.message,
    });
  }
});


// -----------------------------------------------------
// CLEAR CACHE
// -----------------------------------------------------

app.get("/api/cache/clear", (req, res) => {
  cardsCache = null;
  cardsCacheTime = 0;

  console.log(
    "[cache] memory cache cleared"
  );

  return res.json({
    ok: true,
  });
});


// -----------------------------------------------------
// IMAGE PROXY
// -----------------------------------------------------

app.get("/api/image", async (req, res) => {
  try {
    const imageUrl =
      String(
        req.query.url || ""
      ).trim();

    if (!imageUrl) {
      return res
        .status(400)
        .send("Missing url");
    }

    let url;

    try {
      url =
        new URL(imageUrl);
    } catch {
      return res
        .status(400)
        .send("Invalid URL");
    }

    if (
      url.protocol !== "https:"
    ) {
      return res
        .status(400)
        .send(
          "Only HTTPS images are allowed"
        );
    }

    /*
     * Only allow Riot's CDN.
     * Prevents this endpoint becoming
     * an unrestricted web proxy.
     */
    const allowedHosts = [
      "cmsassets.rgpub.io",
    ];

    if (
      !allowedHosts.includes(
        url.hostname
      )
    ) {
      return res
        .status(403)
        .send(
          "Image host not allowed"
        );
    }

    const fetch =
      await getFetch();

    const controller =
      new AbortController();

    const timeout =
      setTimeout(() => {
        controller.abort();
      }, 30000);

    try {
      const response =
        await fetch(
          url.toString(),
          {
            signal:
              controller.signal,

            headers: {
              "User-Agent":
                "Riftbound-Guide-Builder/1.0",
            },
          }
        );

      if (!response.ok) {
        return res
          .status(response.status)
          .send(
            `Image fetch failed: ${response.status}`
          );
      }

      const contentType =
        response.headers.get(
          "content-type"
        ) || "image/jpeg";

      if (
        !contentType.startsWith(
          "image/"
        )
      ) {
        return res
          .status(400)
          .send(
            "URL is not an image"
          );
      }

      const arrayBuffer =
        await response.arrayBuffer();

      const buffer =
        Buffer.from(
          arrayBuffer
        );

      res.setHeader(
        "Content-Type",
        contentType
      );

      res.setHeader(
        "Cache-Control",
        "public, max-age=86400"
      );

      return res.send(
        buffer
      );
    } finally {
      clearTimeout(timeout);
    }
  } catch (err) {
    console.error(
      "[image proxy]",
      err.message
    );

    return res
      .status(500)
      .send(
        "Image proxy error"
      );
  }
});


// -----------------------------------------------------
// START SERVER
// -----------------------------------------------------

app.listen(PORT, () => {
  console.log("");
  console.log(
    "========================================"
  );

  console.log(
    "⚔️  Riftbound Guide Builder"
  );

  console.log(
    "========================================"
  );

  console.log("");

  console.log(
    `Server:  http://localhost:${PORT}`
  );

  console.log(
    `Cards:   http://localhost:${PORT}/api/cards`
  );

  console.log(
    `Search:  http://localhost:${PORT}/api/search?q=draven`
  );

  console.log(
    `Debug:   http://localhost:${PORT}/api/debug`
  );

  console.log("");
});