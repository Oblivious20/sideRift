import { useState, useEffect, useMemo, useRef } from "react";
import { toPng } from "html-to-image";
import { getCodeFromDeck, getDeckFromCode } from "@piltoverarchive/riftbound-deck-codes";
import { cloudEnabled, deleteGuideRemote, describeUser, signInWithDiscord, signOut, supabase, syncLibrary, upsertGuide } from "./cloud";

// Card data comes from RiftHunt's bulk export of Riot's official card data
// (https://rifthunt.com/api/), which includes every set up to Radiance.
// Images go through wsrv.nl (a free image CDN that sends CORS headers,
// which html-to-image needs for PNG export). No local server required.
const CARD_DATA_URL = "https://api.rifthunt.com/bulk/cards";
const IMAGE_PROXY = "https://wsrv.nl/?url=";

// Promo and box-set reprints. A card that also exists in a main set keeps
// its main-set printing, because deck codes can only encode main sets.
const PROMO_SETS = new Set(["OPP", "PR", "JDG", "KDA", "RWB", "SGN", "ARC", "FND"]);

function toNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : value;
}

// "ogn-007a-298" -> { code: "OGN-007a", total: "298" }
// "rad-r01" -> "RAD-R01", "ven-sp1-005" -> "VEN-SP1", "ogn-299*-298" -> "OGN-299*"
function cardCodeFromId(id) {
  const [set, num, total] = String(id || "").split("-");
  if (!set || !num) return { code: "", total: "" };
  const number = num.replace(/^[a-z]+/i, (prefix) => prefix.toUpperCase());
  return { code: `${set.toUpperCase()}-${number}`, total: total || "" };
}

function parseCard(raw) {
  const id = raw.riftboundId || raw.id || "";
  const { code, total } = cardCodeFromId(id);
  const name = raw.cleanName || raw.name || "";
  return {
    id,
    name,
    cleanName: name,
    publicCode: total ? `${code}/${total}` : code,
    code,
    collectorNumber: raw.num ?? null,
    setId: raw.set || "",
    setLabel: raw.setName || raw.set || "",
    type: raw.type || "",
    supertype: raw.supertype || null,
    rarity: raw.rarity || "",
    domain: Array.isArray(raw.domains) ? raw.domains : [],
    energy: toNumber(raw.energy),
    might: toNumber(raw.might),
    power: toNumber(raw.power),
    imageUrl: raw.imgUrl || null,
    artist: raw.artist || "",
    altArt: raw.alt === true,
    signature: raw.sig === true,
    variant: raw.over === true || (raw.variant != null && raw.variant !== "base" && raw.variant !== "alternate" && raw.variant !== "signature"),
    orientation: raw.orientation || "portrait",
    text: raw.text || "",
    textHtml: raw.rich || "",
  };
}

// Keep one printing per card name, preferring the plain main-set version
// over alt arts, signatures, overnumbered/showcase prints and promos.
function deduplicateCards(cards) {
  const score = (c) =>
    (c.altArt ? 10 : 0) + (c.signature ? 10 : 0) + (c.variant ? 5 : 0) + (PROMO_SETS.has(c.setId) ? 3 : 0);
  const seen = new Map();
  for (const card of cards) {
    if (!card.name) continue;
    const key = card.name.trim().toLowerCase();
    const existing = seen.get(key);
    if (!existing || score(card) < score(existing)) seen.set(key, card);
  }
  return [...seen.values()];
}

// Every printing (including alt arts) by card code, e.g. "OGN-007a".
// Deck codes reference exact printings, so this map is built before dedupe.
let cardByCode = new Map();

function baseCardCode(publicCode) {
  return String(publicCode || "").split("/")[0].trim().toUpperCase();
}

async function fetchCards() {
  const r = await fetch(CARD_DATA_URL);
  if (!r.ok) throw new Error(`Card database responded ${r.status}`);
  const data = await r.json();
  const rawCards = Array.isArray(data) ? data : data?.cards;
  if (!Array.isArray(rawCards)) throw new Error("Card database returned invalid data");

  const all = rawCards.map(parseCard);
  cardByCode = new Map();
  for (const card of all) {
    const k = card.code.toUpperCase();
    if (k && !cardByCode.has(k)) cardByCode.set(k, card);
  }

  return { cards: deduplicateCards(all) };
}

// ── DECK CODES (Piltover Archive format) ───────────────────────────────────
const DECK_CODE_SECTIONS = [
  ["legend", "Legend"],
  ["champion", "Champion"],
  ["mainDeck", "MainDeck"],
  ["battlefields", "Battlefields"],
  ["runes", "Runes"],
  ["sideboard", "Sideboard"],
];

function deckSectionsToText(sections) {
  return DECK_CODE_SECTIONS.filter(([key]) => sections[key]?.length)
    .map(([key, label]) => [`${label}:`, ...sections[key].map((c) => `${c.count} ${c.name}`)].join("\n"))
    .join("\n");
}

// Decodes a deck code into the app's text decklist format.
// Returns { text, missing } where missing lists card codes we don't know.
function deckTextFromCode(input) {
  const code = String(input || "").replace(/\s+/g, "");
  if (!code) throw new Error("Paste a deck code first.");

  let deck;
  try {
    deck = getDeckFromCode(code);
  } catch {
    throw new Error("That doesn't look like a valid deck code.");
  }

  const sections = { legend: [], champion: [], mainDeck: [], battlefields: [], runes: [], sideboard: [] };
  const missing = [];
  const add = (section, name, count) => {
    const existing = sections[section].find((c) => c.name === name);
    if (existing) existing.count += count;
    else sections[section].push({ name, count });
  };
  const resolve = (cardCode) => {
    const card = cardByCode.get(String(cardCode || "").toUpperCase());
    if (!card) missing.push(cardCode);
    return card;
  };

  for (const { cardCode, count } of deck.mainDeck || []) {
    const card = resolve(cardCode);
    if (!card) continue;
    if (card.type === "Legend") add("legend", getLegendFullName(card) || card.name, count);
    else if (card.type === "Rune") add("runes", card.name, count);
    else if (card.type === "Battlefield") add("battlefields", card.name, count);
    else add("mainDeck", card.name, count);
  }
  for (const extra of deck.additionalLegends || []) {
    const card = resolve(typeof extra === "string" ? extra : extra?.cardCode);
    if (card) add("legend", getLegendFullName(card) || card.name, 1);
  }
  for (const { cardCode, count } of deck.sideboard || []) {
    const card = resolve(cardCode);
    if (card) add("sideboard", card.name, count);
  }

  // Chosen champion: use the one stored in the code, otherwise the first
  // main-deck unit named after the Legend's character.
  const chosen = deck.chosenChampion ? cardByCode.get(String(deck.chosenChampion).toUpperCase()) : null;
  const legendCard = sections.legend[0] ? lookupCard(sections.legend[0].name, "Legend") : null;
  const character = legendCard ? getLegendTitle(legendCard) : "";
  const championName =
    chosen?.name ||
    sections.mainDeck.find((c) => character && normalizeName(c.name).startsWith(`${normalizeName(character)},`))?.name;
  if (championName) add("champion", championName, 1);

  if (!sections.mainDeck.length && !sections.legend.length) throw new Error("This deck code doesn't contain any known cards.");
  return { text: deckSectionsToText(sections), missing };
}

// Encodes the current decklist as a Piltover Archive deck code.
function deckCodeFromParsed(parsed) {
  const missing = [];
  const codeFor = (name, wantedType) => {
    const card = lookupCard(name, wantedType);
    const code = baseCardCode(card?.publicCode);
    if (!code) missing.push(name);
    return code;
  };
  const collect = (entries, wantedType, into) => {
    for (const { name, count } of entries) {
      const cardCode = codeFor(name, wantedType);
      if (!cardCode) continue;
      const existing = into.find((c) => c.cardCode === cardCode);
      if (existing) existing.count += count;
      else into.push({ cardCode, count });
    }
    return into;
  };

  const main = [];
  collect(parsed.legend.slice(0, 1), "Legend", main);
  collect(parsed.mainDeck, null, main);
  collect(parsed.battlefields, "Battlefield", main);
  collect(parsed.runes, "Rune", main);
  const side = collect(parsed.sideboard, null, []);
  const champion = parsed.champion[0] ? codeFor(parsed.champion[0].name) : undefined;
  const extraLegends = parsed.legend.slice(1).map((l) => codeFor(l.name, "Legend")).filter(Boolean);

  if (!main.length) throw new Error("Add some cards to your decklist first.");
  const code = getCodeFromDeck(main, side, champion || undefined, extraLegends.length ? extraLegends : undefined);
  return { code, missing };
}

// ── DESIGN TOKENS ──────────────────────────────────────────────────────────
// One small scale for type, spacing, radii and neutral/semantic colors.
// Deck-specific accent colors still come from deriveTheme(runes); these
// tokens cover everything that should stay the same whatever the deck.
const FONT = {
  xxs: 10, // micro labels (stat captions, print-only chips)
  xs: 11, // uppercase labels, pills, table headers
  sm: 12, // secondary copy
  md: 13, // body copy, buttons
  base: 14, // inputs, card names
  lg: 15, // row titles, section titles
  xl: 18, // panel headings
  xxl: 26, // empty-state icons
  display: 36, // guide title
};

const SPACE = { xxs: 2, xs: 4, sm: 6, md: 8, lg: 12, xl: 16, xxl: 24, xxxl: 32 };

const RADIUS = { sm: 6, md: 8, lg: 12, xl: 16, pill: 999 };

// Inter for all UI text; Cinzel only for the guide title / brand mark so
// the exported guide keeps a little card-game flavour.
const FONT_FAMILY = {
  display: "'Inter',system-ui,-apple-system,'Segoe UI',sans-serif",
  body: "'Inter',system-ui,-apple-system,'Segoe UI',sans-serif",
  mono: "'JetBrains Mono',ui-monospace,SFMono-Regular,Menlo,monospace",
  brand: "'Cinzel',serif",
};

// Text colors are tuned to stay at or above ~4.5:1 on the near-black panels
// (the old #333/#444/#2a2a2a greys were close to invisible).
const COLOR = {
  text: "#f4f4f5",
  textSoft: "#d4d4d8",
  textMuted: "#a1a1aa",
  textSubtle: "#8f8f99",
  textFaint: "#76767f",
  placeholder: "#6b6b74",

  gold: "#d4c090",
  goldSoft: "#d4b080",
  champion: "#b0b0d4",
  ember: "#ff7a50",
  battlefield: "#e6a15b",
  rune: "#a080c0",

  good: "#4ade80",
  even: "#facc15",
  tough: "#f87171",
  in: "#4ade80",
  out: "#f87171",
  danger: "#ef4444",
  dangerText: "#fca5a5",
  info: "#60a5fa",

  bg: "#0a0f18",
  panel: "rgba(15,21,32,0.86)",
  panelRaised: "#151c29",
  gilt: "#d9b56a",
  surface: "rgba(255,255,255,0.04)",
  surfaceHover: "rgba(255,255,255,0.07)",
  borderSubtle: "rgba(255,255,255,0.08)",
  borderFaint: "rgba(255,255,255,0.05)",
  borderStrong: "rgba(255,255,255,0.14)",
  cardBg: "#141417",
  cardBorder: "rgba(255,255,255,0.1)",
  cardBorderStrong: "rgba(255,255,255,0.18)",
  menuBg: "#131a26",
};

const SHADOW = {
  card: "0 4px 14px rgba(0,0,0,0.45)",
  panel: "0 1px 2px rgba(0,0,0,0.3)",
  menu: "0 12px 32px rgba(0,0,0,0.5), 0 0 0 1px rgba(255,255,255,0.06)",
};

// ── CONSTANTS ──────────────────────────────────────────────────────────────
const MATCHUP_TYPES = ["Good Matchup", "Even Matchup", "Tough Matchup"];
const MATCHUP_COLOR = {
  "Good Matchup": COLOR.good,
  "Even Matchup": COLOR.even,
  "Tough Matchup": COLOR.tough,
};
const DOMAIN_COLORS = {
  Fury: { bg: "#3a0000", border: "#c0392b", text: "#ff8888" },
  Calm: { bg: "#003a10", border: "#27ae60", text: "#7affa8" },
  Mind: { bg: "#00103a", border: "#2980b9", text: "#7ab8ff" },
  Body: { bg: "#2a1800", border: "#e67e22", text: "#ffb060" },
  Chaos: { bg: "#1a003a", border: "#8e44ad", text: "#cc88ff" },
  Order: { bg: "#2a2a00", border: "#f1c40f", text: "#ffe060" },
  Colorless: { bg: "#1a1a1a", border: "#888", text: "#ccc" },
};

// ── THEME SYSTEM ──────────────────────────────────────────────────────────
const DOMAIN_RAW = {
  Fury: { r: 192, g: 57, b: 43, dark: { r: 58, g: 0, b: 0 } },
  Calm: { r: 39, g: 174, b: 96, dark: { r: 0, g: 58, b: 16 } },
  Mind: { r: 41, g: 128, b: 185, dark: { r: 0, g: 16, b: 58 } },
  Body: { r: 230, g: 126, b: 34, dark: { r: 42, g: 24, b: 0 } },
  Chaos: { r: 142, g: 68, b: 173, dark: { r: 26, g: 0, b: 58 } },
  Order: { r: 241, g: 196, b: 15, dark: { r: 42, g: 42, b: 0 } },
  Colorless: { r: 136, g: 136, b: 136, dark: { r: 26, g: 26, b: 26 } },
};

// Neutral dark surfaces everywhere; the deck's rune domains only tint the
// accent color, active states and a soft glow at the top of the page.
function buildTheme(primaryRgb, secondaryRgb) {
  const [r1, g1, b1] = primaryRgb;
  const [r2, g2, b2] = secondaryRgb;
  const mix = [(r1 + r2) / 2, (g1 + g2) / 2, (b1 + b2) / 2].map(Math.round);
  const toHex = (r, g, b) =>
    `#${[r, g, b].map((v) => Math.round(Math.min(255, v)).toString(16).padStart(2, "0")).join("")}`;
  // Lighten toward white so accent text stays readable on dark panels.
  const lift = (c, t) => c + (255 - c) * t;
  const rgba = ([r, g, b], a) => `rgba(${r},${g},${b},${a})`;

  const primary = toHex(r1, g1, b1);
  const secondary = toHex(r2, g2, b2);
  const accent = toHex(lift(mix[0], 0.35), lift(mix[1], 0.35), lift(mix[2], 0.35));

  return {
    primary,
    secondary,
    accent,
    bg: COLOR.bg,
    bgCard: COLOR.panelRaised,
    bgPanel: COLOR.panel,
    border: COLOR.borderSubtle,
    borderBright: rgba(mix, 0.55),
    glow: rgba(mix, 0.12),
    // "gradient" is the fill for primary buttons and active tabs.
    gradient: `linear-gradient(180deg, ${toHex(lift(r1, 0.08), lift(g1, 0.08), lift(b1, 0.08))}, ${primary})`,
    topbar: "rgba(10,15,24,0.74)",
    // Midnight-blue base with a faint arcane teal and gilded glow, plus a
    // soft tint from the deck's own domains.
    backgroundGradient: [
      `radial-gradient(1100px 500px at 50% -160px, ${rgba([r1, g1, b1], 0.13)}, transparent 70%)`,
      `radial-gradient(800px 380px at 100% -80px, ${rgba([r2, g2, b2], 0.08)}, transparent 70%)`,
      "radial-gradient(900px 600px at 0% 0%, rgba(40,120,150,0.10), transparent 65%)",
      "radial-gradient(1000px 520px at 50% 115%, rgba(217,181,106,0.07), transparent 70%)",
      `linear-gradient(180deg, #0c1320 0%, ${COLOR.bg} 55%, #080c14 100%)`,
    ].join(", "),
    scrollThumb: "rgba(255,255,255,0.14)",
  };
}

function deriveTheme(runes) {
  if (!runes || runes.length === 0) return buildTheme([192, 57, 43], [139, 0, 0]);

  const domains = [...new Set(runes.map((r) => r.name.replace(/\s*rune\s*/i, "").trim()))];
  const first = DOMAIN_RAW[domains[0]] || DOMAIN_RAW.Colorless;
  const second = DOMAIN_RAW[domains[1] || domains[0]] || DOMAIN_RAW.Colorless;
  return buildTheme([first.r, first.g, first.b], [second.r, second.g, second.b]);
}

// ── DECKLIST PARSER ────────────────────────────────────────────────────────
const DECK_SECTION_MAP = {
  legend: "legend",
  champion: "champion",
  maindeck: "mainDeck",
  "main deck": "mainDeck",
  main: "mainDeck",
  battlefields: "battlefields",
  battlefield: "battlefields",
  runes: "runes",
  rune: "runes",
  sideboard: "sideboard",
  side: "sideboard",
  sidedeck: "sideboard",
};

function parseDecklist(text) {
  const result = { legend: [], champion: [], mainDeck: [], battlefields: [], runes: [], sideboard: [] };
  let section = null;

  const MAP = DECK_SECTION_MAP;

  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;

    const hdr = line.match(/^([A-Za-z\s]+):?\s*$/);
    if (hdr) {
      const k = hdr[1].trim().toLowerCase();
      if (MAP[k]) {
        section = MAP[k];
        continue;
      }
    }

    if (!section) continue;

    const m = line.match(/^(\d+)\s+(.+)$/);
    if (m) result[section].push({ count: parseInt(m[1], 10), name: m[2].trim() });
  }

  return result;
}

function expandCards(cards) {
  return cards.flatMap((c) => Array(c.count).fill(c.name));
}

// ── GLOBAL CARD STORE ──────────────────────────────────────────────────────
let cardMap = null; // Map<lookupKey, card[]>
let legendsArr = [];
let allCardsArr = [];
let loadPromise = null;

// Riot's card feed sometimes exposes a Legend only by its title
// ("Heart of the Tempest") instead of its character ("Kennen").
// These fallbacks cover the common card pool immediately; Data Dragon below
// fills the same map for every League champion at startup.
const LEGEND_CHARACTER_FALLBACKS = {
  darkchild: "Annie",
  mightofdemacia: "Garen",
  ladyofluminosity: "Lux",
  wujubladesman: "Master Yi",
  heraldofarcane: "Viktor",
  loosecannon: "Jinx",
  blindmonk: "Lee Sin",
  ninetailedfox: "Ahri",
  handofnoxus: "Darius",
  daughterofthevoid: "Kai'Sa",
  radiantdawn: "Leona",
  bountyhunter: "Miss Fortune",
  boss: "Sett",
  swiftscout: "Teemo",
  relentlessstorm: "Volibear",
  unforgiven: "Yasuo",
  weaponofthefaithful: "Aphelios",
  emperorofthesands: "Azir",
  grandduelist: "Fiora",
  bladedancer: "Irelia",
  purifier: "Lucian",
  mechanizedmenace: "Rumble",
  halfdragon: "Shyvana",
  yordlegunner: "Tristana",
  cardmaster: "Twisted Fate",
  arrowofretribution: "Varus",
  rogueassassin: "Akali",
  witchbetweenworlds: "Aurora",
  gloriousexecutioner: "Draven",
  prodigalexplorer: "Ezreal",
  heartofthetempest: "Kennen",
  voidreaver: "Kha'Zix",
  voidburrower: "Rek'Sai",
  pridestalker: "Rengar",
  gloomist: "Vex",
  matriarchofwar: "Ambessa",
  scornofthemoon: "Diana",
  soulsreflection: "Mel",
  curatorofthesands: "Nasus",
  eyeoftwilight: "Shen",
  firebelowthemountain: "Ornn",
};

const legendCharacterByTitle = new Map(Object.entries(LEGEND_CHARACTER_FALLBACKS));

const STARTER_LEGENDS_BY_CODE = {
  "OGS-017": { character: "Annie", title: "Dark Child" },
  "OGS-019": { character: "Master Yi", title: "Wuju Bladesman" },
  "OGS-021": { character: "Lux", title: "Lady of Luminosity" },
  "OGS-023": { character: "Garen", title: "Might of Demacia" },
};

function normalizeLegendLookupKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(/^the/, "");
}

async function loadLegendCharacterNames() {
  try {
    const versionsResponse = await fetch("https://ddragon.leagueoflegends.com/api/versions.json");
    if (!versionsResponse.ok) throw new Error(`versions ${versionsResponse.status}`);

    const versions = await versionsResponse.json();
    const version = versions?.[0];
    if (!version) throw new Error("No Data Dragon version returned");

    const championsResponse = await fetch(
      `https://ddragon.leagueoflegends.com/cdn/${version}/data/en_US/champion.json`
    );
    if (!championsResponse.ok) throw new Error(`champions ${championsResponse.status}`);

    const payload = await championsResponse.json();
    for (const champion of Object.values(payload?.data || {})) {
      const key = normalizeLegendLookupKey(champion.title);
      if (key && champion.name) legendCharacterByTitle.set(key, champion.name);
    }
  } catch (err) {
    console.warn("[legends] Could not refresh champion names; using built-in names:", err);
  }
}

function addCardKey(map, key, card) {
  if (!key) return;
  const k = key.toLowerCase().trim();
  if (!k) return;

  const arr = map.get(k) || [];
  if (!arr.some((c) => c.id === card.id)) arr.push(card);
  map.set(k, arr);
}

let cardLoadError = null;

async function loadCards() {
  if (cardMap) return;
  if (loadPromise) return loadPromise;

  loadPromise = Promise.all([
    fetchCards(),
    loadLegendCharacterNames(),
  ])
    .then(([{ cards = [] }]) => {
      cardMap = new Map();

      for (const c of cards) {
        const keys = [
          c.cleanName,
          c.name,
          c.name?.split(",")[0]?.trim(),
          c.cleanName?.split(",")[0]?.trim(),
          c.name?.replace(/[^a-z0-9]/gi, ""),
          c.cleanName?.replace(/[^a-z0-9]/gi, ""),
          c.name?.split(",")[0]?.replace(/[^a-z0-9]/gi, ""),
          c.cleanName?.split(",")[0]?.replace(/[^a-z0-9]/gi, ""),
        ].filter(Boolean);

        for (const key of keys) addCardKey(cardMap, key, c);
      }

      allCardsArr = cards.filter((c) => c.name && c.type);

      legendsArr = cards
        .filter((c) => c.type === "Legend")
        .sort((a, b) => getLegendFullName(a).localeCompare(getLegendFullName(b)));

      console.log(`[cards] ${cards.length} total, ${legendsArr.length} legends`);
    })
    .catch((err) => {
      console.error("[loadCards]", err);
      cardLoadError = String(err?.message || err);
      cardMap = new Map();
    });

  return loadPromise;
}

function normalizeName(name) {
  return name?.trim().toLowerCase() || "";
}

function dedupeCards(cards) {
  return [...new Map(cards.map((c) => [c.id, c])).values()];
}

function lookupCard(name, wantedType = null) {
  if (!cardMap || !name) return null;

  const raw = normalizeName(name);
  const first = raw.split(",")[0].trim();
  const compact = raw.replace(/[^a-z0-9]/gi, "");
  const compactFirst = first.replace(/[^a-z0-9]/gi, "");

  // Match the full Legend name first. The current card snapshot stores
  // names such as "Kennen, Heart of the Tempest" in full. Older sources
  // sometimes exposed only the subtitle, so keep that as a fallback.
  if (wantedType === "Legend") {
    const subtitle = raw.includes(",")
      ? raw.split(",").slice(1).join(",").trim()
      : raw;
    const compactSubtitle = subtitle.replace(/[^a-z0-9]/gi, "");

    const exactLegendCandidates = legendsArr.filter((card) =>
      [card.name, card.cleanName]
        .filter(Boolean)
        .map((value) => normalizeName(value))
        .some(
          (value) =>
            value === raw ||
            value.replace(/[^a-z0-9]/gi, "") === compact
        )
    );

    const subtitleLegendCandidates = legendsArr.filter((card) =>
      [card.name, card.cleanName]
        .filter(Boolean)
        .map((value) => normalizeName(value))
        .some((value) => {
          const cardSubtitle = value.includes(",")
            ? value.split(",").slice(1).join(",").trim()
            : value;

          return (
            cardSubtitle === subtitle ||
            cardSubtitle.replace(/[^a-z0-9]/gi, "") === compactSubtitle
          );
        })
    );

    const legendCandidates = exactLegendCandidates.length
      ? exactLegendCandidates
      : subtitleLegendCandidates;

    if (legendCandidates.length) {
      // Prefer a normal/base printing when the API exposes variant flags.
      return (
        legendCandidates.find(
          (c) => !c.variant && !c.altArt && !c.signature
        ) ||
        legendCandidates.find((c) => !c.variant) ||
        legendCandidates[0]
      );
    }

    // Never fall through to the generic lookup for a Legend slot, because
    // that could resolve to the character's Champion or Unit card.
    return null;
  }

  const normalizedNames = (c) =>
    [c.name, c.cleanName].filter(Boolean).map((v) => normalizeName(v));
  const compactNames = (c) =>
    normalizedNames(c).map((v) => v.replace(/[^a-z0-9]/gi, ""));

  // 1) Prefer an exact full-name match first.
  //    IMPORTANT: do not reject an exact name just because the API's type
  //    label differs from our UI slot label ("Legend"/"Champion").
  let exactCandidates = [];
  for (const key of [raw, compact]) {
    const arr = cardMap.get(key);
    if (arr?.length) exactCandidates.push(...arr);
  }
  exactCandidates = dedupeCards(exactCandidates);

  const exactFullMatches = exactCandidates.filter(
    (c) => normalizedNames(c).includes(raw) || compactNames(c).includes(compact)
  );

  if (exactFullMatches.length) {
    // Use the requested slot only as a tie-breaker among exact-name matches.
    // Champion cards are commonly primary type "Unit" with a Champion label.
    const matchesWantedType = (c) => {
      if (!wantedType) return true;
      if (c.type === wantedType) return true;

      const labels = [
        ...(Array.isArray(c.cardTypeLabels) ? c.cardTypeLabels : []),
        ...(Array.isArray(c.typeLabels) ? c.typeLabels : []),
        ...(Array.isArray(c.subtypes) ? c.subtypes : []),
        ...(Array.isArray(c.tags) ? c.tags : []),
      ].map((x) => String(x).toLowerCase());

      return labels.includes(String(wantedType).toLowerCase());
    };

    return exactFullMatches.find(matchesWantedType) || exactFullMatches[0];
  }

  // 2) Only after exact matching fails, try the comma-stripped aliases.
  let candidates = [];
  for (const key of [first, compactFirst]) {
    const arr = cardMap.get(key);
    if (arr?.length) candidates.push(...arr);
  }

  // 3) Last-resort prefix search.
  if (!candidates.length && first.length > 2) {
    for (const [k, arr] of cardMap.entries()) {
      if (k.startsWith(first) || k.startsWith(compactFirst)) candidates.push(...arr);
    }
  }

  candidates = dedupeCards(candidates);

  // For ambiguous/broad matches, prefer the requested type when available,
  // but don't return null solely because the backend uses a different label.
  if (wantedType) {
    const typed = candidates.find((c) => c.type === wantedType);
    if (typed) return typed;
  }

  return candidates[0] || null;
}

function useCardStore() {
  const [ready, setReady] = useState(!!cardMap);
  const [error, setError] = useState(cardLoadError);

  useEffect(() => {
    if (cardMap) {
      setReady(true);
      setError(cardLoadError);
      return;
    }
    // loadCards() never rejects: on failure it leaves an empty card map so the
    // app stays usable, and records the reason in cardLoadError.
    loadCards().then(() => {
      setReady(true);
      setError(cardLoadError);
    });
  }, []);

  return { ready, error, cardCount: cardMap?.size || 0, legendCount: legendsArr.length };
}

// ── CARD UI PRIMITIVES ─────────────────────────────────────────────────────
function proxiedImageUrl(url) {
  return url ? `${IMAGE_PROXY}${encodeURIComponent(url)}` : null;
}

// Returns the proxied image src, or null once the image failed to load.
// The failure flag resets whenever the source image changes.
function useCardImage(imageUrl) {
  const [fail, setFail] = useState(false);
  useEffect(() => setFail(false), [imageUrl]);
  return { src: imageUrl && !fail ? proxiedImageUrl(imageUrl) : null, onError: () => setFail(true) };
}

function cardInitial(label) {
  return (label || "?").charAt(0).toUpperCase();
}

// One component for every card picture in the app: small thumbnails, large
// "framed" cards and legend minis. Pass `name` to look the card up, or
// `imageUrl` + `label` when the card object is already known.
function CardImage({
  name,
  wantedType = null,
  imageUrl,
  label,
  w = 38,
  h = 53,
  radius = RADIUS.sm,
  border = `1px solid ${COLOR.cardBorder}`,
  framed = false,
  fallbackColor = COLOR.ember,
  title,
}) {
  const card = imageUrl === undefined && name ? lookupCard(name, wantedType) : null;
  const text = label ?? name;
  const { src, onError } = useCardImage(imageUrl ?? card?.imageUrl);

  return (
    <div
      title={title}
      style={{
        width: w,
        height: h,
        borderRadius: framed ? RADIUS.md : radius,
        overflow: "hidden",
        flexShrink: 0,
        border: framed ? `2px solid ${COLOR.cardBorderStrong}` : border,
        background: COLOR.cardBg,
        boxShadow: framed ? SHADOW.card : undefined,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {src ? (
        <img
          src={src}
          alt={text || ""}
          onError={onError}
          style={{ width: "100%", height: "100%", objectFit: "cover", objectPosition: "top center" }}
        />
      ) : (
        <span
          style={{
            fontSize: Math.max(FONT.xxs, Math.round(w * 0.28)),
            color: fallbackColor,
            fontFamily: FONT_FAMILY.display,
            fontWeight: 700,
          }}
        >
          {cardInitial(text)}
        </span>
      )}
    </div>
  );
}

function BfCard({ name, note }) {
  const card = lookupCard(name);
  const { src, onError } = useCardImage(card?.imageUrl);
  const shadowText = "0 1px 4px rgba(0,0,0,0.9)";

  return (
    <div
      style={{
        position: "relative",
        borderRadius: RADIUS.md,
        overflow: "hidden",
        border: `1.5px solid ${COLOR.cardBorder}`,
        height: 84,
        width: 230,
        background: COLOR.cardBg,
      }}
    >
      {src && (
        <img
          src={src}
          alt={name}
          onError={onError}
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            objectFit: "cover",
            objectPosition: "center",
            opacity: 0.75,
            transform: "scale(1.5)",
          }}
        />
      )}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background: "linear-gradient(90deg,rgba(0,0,0,0.82) 0%,rgba(0,0,0,0.15) 65%,rgba(0,0,0,0.45) 100%)",
        }}
      />
      <div
        style={{
          position: "relative",
          zIndex: 1,
          padding: `${SPACE.md}px ${SPACE.lg}px`,
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
        }}
      >
        <div style={{ fontWeight: 700, color: COLOR.text, fontSize: FONT.base, fontFamily: FONT_FAMILY.display, textShadow: shadowText }}>
          {name || "Battlefield"}
        </div>
        {note && (
          <div style={{ fontSize: FONT.sm, color: COLOR.goldSoft, fontFamily: FONT_FAMILY.display, textShadow: shadowText }}>
            {note}
          </div>
        )}
      </div>
    </div>
  );
}

// Swap badge: card art + "2× Name", tinted red for OUT and green for IN.
function Badge({ name, count, isOut }) {
  const tone = isOut ? COLOR.out : COLOR.in;

  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: SPACE.sm,
        background: isOut ? "rgba(248,113,113,0.07)" : "rgba(74,222,128,0.07)",
        border: `1px solid ${isOut ? "rgba(248,113,113,0.2)" : "rgba(74,222,128,0.2)"}`,
        borderRadius: RADIUS.md,
        padding: `3px ${SPACE.md}px 3px ${SPACE.xs}px`,
        color: COLOR.text,
        fontSize: FONT.md,
        fontWeight: 500,
        fontFamily: FONT_FAMILY.display,
        whiteSpace: "nowrap",
      }}
    >
      <CardImage name={name} w={22} h={31} radius={3} border="none" />
      <span style={{ fontWeight: 700, fontSize: FONT.sm, color: tone, fontVariantNumeric: "tabular-nums" }}>{count}×</span>
      {(name || "").split(",")[0]}
    </span>
  );
}

// Official Riftbound domain symbols (from the League of Legends wiki,
// RB_<domain>_icon.svg). Each is a colored disc with a white glyph.
const RUNE_ICONS = {
  Body: {
    color: "#E87600",
    glyph: [
      "M16.5401 6.5332L15.5801 8.0101C16.4662 9.33933 17.3155 10.6686 18.2017 11.9978C17.3155 13.327 16.4662 14.6563 15.5801 15.9855L16.5401 17.4624L20.1217 11.9978L16.5401 6.5332Z",
      "M5.79496 11.9978C6.68111 10.6686 7.53043 9.33933 8.41658 8.0101L7.45654 6.5332L3.875 11.9978L7.45654 17.4624L8.41658 15.9855C7.53043 14.6563 6.68111 13.327 5.79496 11.9978Z",
      "M11.9978 5.34961L7.71484 11.9958L11.9978 18.6419L16.2809 11.9958L11.9978 5.34961ZM11.9978 15.6512L9.6348 11.9958L11.9978 8.34037V15.6142V15.6512Z",
    ],
  },
  Calm: {
    color: "#488C38",
    glyph: [
      "M18.6466 13.0337C18.6466 12.6275 18.5727 12.2214 18.4989 11.8521C18.4989 11.6675 18.4251 11.5198 18.3881 11.3352C17.0589 6.09213 12.0005 4.61523 12.0005 4.61523C11.2251 4.91062 10.2651 5.35369 9.34199 6.05523C6.7943 7.97523 5.87121 10.6337 5.57582 11.7414C5.50198 12.1475 5.42814 12.5537 5.35429 13.0337C5.02199 16.3198 7.90199 19.0522 11.2989 19.3845L10.7451 15.0645C10.7082 14.7322 10.5236 14.4368 10.2282 14.2891C9.08355 13.6614 8.34505 12.4429 8.34505 11.0768C8.34505 10.6706 8.41891 9.96907 8.93584 9.04599C10.0066 7.12599 12.0374 5.98137 12.0374 5.98137C12.9235 6.49829 14.1051 7.38448 14.9543 8.78756C15.3235 9.41525 15.7297 10.0799 15.7297 11.0399C15.7297 11.3722 15.7297 12.5168 14.9912 13.2552C14.6589 13.5875 14.4743 13.8829 13.8466 14.2522C13.5512 14.3999 13.3666 14.6952 13.3297 15.0275L12.7389 19.3476C16.0989 19.0153 18.942 16.2829 18.6835 12.9968L18.6466 13.0337ZM15.6559 11.5568C15.6559 11.5568 15.6559 11.5568 15.6559 11.5198V11.5568Z",
      "M14.2159 11.0787C14.2159 9.86023 13.219 8.86328 12.0006 8.86328C10.7821 8.86328 9.78516 9.86023 9.78516 11.0787C9.78516 12.2971 10.7821 13.294 12.0006 13.294C13.219 13.294 14.2159 12.2971 14.2159 11.0787Z",
    ],
  },
  Chaos: {
    color: "#6A4094",
    glyph: [
      "M18.9776 15.6203L15.9129 17.6511C16.1714 17.1711 16.6884 16.1003 16.6514 14.6234C16.6145 13.1095 15.9868 12.0388 15.6914 11.5957C16.0606 11.7065 16.5038 11.928 16.9469 12.2234C18.4977 13.3311 18.8668 15.0665 18.9776 15.6203Z",
      "M15.1019 14.5885C15.0281 17.0624 12.5173 19.3516 12.1112 19.7208C10.8927 19.1301 9.6741 18.5393 8.49256 17.9854C8.78795 17.9854 9.37881 17.9855 9.96958 17.6162C10.228 17.4686 10.4495 17.2839 10.5972 17.1362C10.228 17.2101 9.85875 17.2101 9.4526 17.2101C7.49568 17.2101 5.94493 16.3978 5.0957 15.807V12.4101C5.39109 12.6316 8.27105 15.0316 10.5972 15.0316C10.9295 15.0316 11.631 15.0316 12.3694 14.6624C14.8064 13.4439 13.0343 11.2285 13.0343 11.2285C13.4035 11.3762 14.3635 11.8562 14.8434 12.927C15.1758 13.6285 15.1387 14.2193 15.1387 14.5885H15.1019Z",
      "M5.05859 8.38625L8.12327 6.35547C7.90173 6.76162 6.8678 8.60775 7.56934 10.7124C7.8278 11.4877 8.23402 12.0416 8.56633 12.4478C8.01248 12.2631 7.08934 11.8939 6.42473 11.1924C5.87088 10.5647 5.35401 9.67856 5.09555 8.38625H5.05859Z",
      "M8.93465 9.38231C9.11927 6.79769 11.3346 4.73 11.9254 4.25C12.9962 4.76692 14.1039 5.28384 15.1747 5.80076L15.544 5.98539C14.7317 6.28077 13.9193 6.53922 13.1439 6.8346C13.9193 6.72383 15.2855 6.57617 16.9102 7.09309C17.7963 7.38848 18.4609 7.79463 18.9409 8.12693V11.5239C18.5347 11.1546 18.1286 10.7854 17.7593 10.4161C16.6147 9.60384 14.9902 8.90234 13.4763 8.90234C12.8487 8.90234 12.2577 9.01308 11.7039 9.27154C9.26696 10.49 11.0393 12.7054 11.0393 12.7054C11.0393 12.7054 9.96848 12.7054 9.37771 11.4869C8.93464 10.6746 8.89773 9.89925 8.93465 9.3454V9.38231Z",
    ],
  },
  Fury: {
    color: "#DF1620",
    glyph: [
      "M11.8158 9.71289C13.145 9.71289 14.2528 10.7836 14.2528 12.1498C14.2528 13.5159 13.182 14.5867 11.8158 14.5867C10.4497 14.5867 9.37891 13.5159 9.37891 12.1498C9.37891 10.7836 10.4497 9.71289 11.8158 9.71289Z",
      "M11.6666 2.99393C11.5927 4.80316 11.482 6.6124 11.4081 8.42163C9.52505 8.64317 8.08508 10.2308 8.08508 12.1508C8.08508 12.5201 8.12197 12.8524 8.23274 13.1847L6.49738 14.1816C6.31277 13.7016 5.83276 12.2247 6.34969 10.4893C7.0143 8.31085 8.71276 7.31394 9.08199 7.0924L11.6666 2.95703V2.99393Z",
      "M3.95117 16.8742C5.57579 16.0619 7.16347 15.2127 8.78809 14.4004C9.89578 15.9142 12.0004 16.3942 13.6989 15.4342C13.9942 15.2496 14.2896 15.0281 14.5112 14.8065L16.2466 15.8035C15.8773 16.2096 14.8065 17.3543 12.9973 17.7604C10.6342 18.2773 8.78809 17.1696 8.41886 16.9481L3.95117 16.8742Z",
      "M19.8275 16.5779C18.3137 15.581 16.7998 14.6209 15.2491 13.624C16.0244 11.8886 15.3598 9.82091 13.6983 8.86091C13.4029 8.6763 13.0706 8.56556 12.7383 8.49172V6.46094C13.2552 6.53478 14.7321 6.8671 15.9875 8.19633C17.5383 9.85786 17.5383 11.8517 17.5383 12.2578C18.3137 13.6978 19.0521 15.1379 19.8275 16.5779Z",
    ],
  },
  Mind: {
    color: "#0F6FA6",
    glyph: [
      "M19.8281 12.0004L17.8711 10.4497C17.8711 10.4497 17.7234 10.2281 17.6865 10.1174C17.0958 8.16045 15.5819 6.60964 13.625 5.98195C13.4034 5.90811 13.1819 5.76045 12.9973 5.61276L11.705 3.95117L10.4865 5.53889C10.3019 5.72351 10.0435 5.8712 9.78504 5.94505C7.71735 6.53582 6.09272 8.16041 5.50195 10.1912C6.12965 9.04657 7.34812 8.30812 8.7512 8.30812C10.8927 8.30812 12.628 10.1174 12.4804 12.2958C12.3696 14.1789 10.8188 15.6927 8.93577 15.8035C7.45885 15.8774 6.16657 15.102 5.50195 13.9204C6.12965 15.9512 7.71731 17.5389 9.74808 18.1666C10.0065 18.2404 10.2281 18.3881 10.4127 18.5727L11.668 20.2343L13.0342 18.462C13.0342 18.462 13.4034 18.1666 13.625 18.0927C15.508 17.4281 17.0219 15.9143 17.6127 13.9943C17.6496 13.8835 17.7234 13.7727 17.7973 13.662L19.7912 12.1112L19.8281 12.0004Z",
    ],
  },
  Order: {
    color: "#D2B400",
    glyph: [
      "M13.4407 8.19319C13.4407 8.19319 14.1792 9.00548 14.1423 9.96548C14.1054 11.0363 13.2563 12.2178 11.9639 12.2547C10.6716 12.2178 9.8223 11.0363 9.78538 9.96548C9.78538 9.00548 10.3392 8.34088 10.4869 8.19319C8.1977 7.67627 5.90856 7.12239 3.65625 6.60547C4.28394 7.82393 4.91171 9.04239 5.57632 10.2978L6.27787 11.5531C6.27787 11.5531 6.53631 11.8855 6.72093 11.9224L10.3393 13.2885L8.75165 15.947C9.82242 17.0178 10.8932 18.0886 11.9639 19.1593C13.0347 18.0886 14.1055 17.0178 15.1762 15.947L13.5886 13.2885L17.207 11.9224C17.3916 11.8486 17.5762 11.7008 17.65 11.5531L18.3516 10.2978C18.9793 9.07931 19.607 7.86085 20.2716 6.60547C17.9824 7.12239 15.693 7.67627 13.4407 8.19319ZM11.9639 17.0916L10.7085 15.8732L11.8531 13.9162L11.9639 13.7686L12.0746 13.9162L13.2192 15.8732L11.9639 17.0916Z",
    ],
  },
};
const RUNE_DISC = "M12 24C18.6274 24 24 18.6274 24 12C24 5.37258 18.6274 0 12 0C5.37258 0 0 5.37258 0 12C0 18.6274 5.37258 24 12 24Z";

function RuneIcon({ domain, size = 18, title }) {
  const icon = RUNE_ICONS[domain];
  if (!icon) {
    return (
      <span
        title={title}
        style={{ display: "inline-block", width: size, height: size, borderRadius: "50%", background: "#71717a", flexShrink: 0 }}
      />
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" role={title ? "img" : undefined} aria-label={title} aria-hidden={title ? undefined : true} style={{ flexShrink: 0, display: "block" }}>
      {title && <title>{title}</title>}
      <path d={RUNE_DISC} fill={icon.color} />
      {icon.glyph.map((d, i) => (
        <path key={i} d={d} fill="#fff" />
      ))}
    </svg>
  );
}

function RuneRow({ name, count }) {
  const domain = name.replace(/\s*rune\s*/i, "").trim();
  const c = DOMAIN_COLORS[domain] || DOMAIN_COLORS.Colorless;

  return (
    <div style={{ display: "flex", alignItems: "center", gap: SPACE.sm, padding: `${SPACE.xxs}px 0` }}>
      <div style={{ display: "flex", gap: SPACE.xs, flexWrap: "wrap" }}>
        {Array(Math.min(count, 12))
          .fill(0)
          .map((_, i) => (
            <RuneIcon key={i} domain={domain} size={18} />
          ))}
      </div>
      <span style={{ fontSize: FONT.md, color: c.text, fontFamily: FONT_FAMILY.display, fontWeight: 700 }}>
        {count}× {name}
      </span>
    </div>
  );
}

// ── LEGEND DROPDOWN ────────────────────────────────────────────────────────
function getLegendParts(legend) {
  const rawName = String(legend?.cleanName || legend?.name || "").trim();
  const cardIdentity = [legend?.publicCode, legend?.code, legend?.id]
    .filter(Boolean)
    .join(" ")
    .toUpperCase();
  const starterIdentity = Object.entries(STARTER_LEGENDS_BY_CODE).find(([code]) =>
    cardIdentity.includes(code)
  )?.[1];

  if (starterIdentity && (!rawName || normalizeLegendLookupKey(rawName) === "starter")) {
    return starterIdentity;
  }

  const commaIndex = rawName.indexOf(",");

  if (commaIndex >= 0) {
    return {
      character: rawName.slice(0, commaIndex).trim(),
      title: rawName.slice(commaIndex + 1).trim(),
    };
  }

  return {
    character: legendCharacterByTitle.get(normalizeLegendLookupKey(rawName)) || "",
    title: rawName,
  };
}

function getLegendTitle(legend) {
  const { character, title } = getLegendParts(legend);
  return character || title;
}

function getLegendSubtitle(legend) {
  return getLegendParts(legend).title;
}

function getLegendFullName(legend) {
  const { character, title } = getLegendParts(legend);
  return character && title ? `${character}, ${title}` : character || title;
}

function getMatchupLegendIds(matchup) {
  const ids = Array.isArray(matchup?.legendIds)
    ? matchup.legendIds
    : matchup?.legendId
      ? [matchup.legendId]
      : [];

  return [...new Set(ids.filter(Boolean))];
}

function normalizeLegendName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function findLegendFromMatchupName(deckName) {
  const wanted = normalizeLegendName(deckName);

  if (!wanted || ["opponent", "unknown", "matchup", "mirror"].includes(wanted)) {
    return null;
  }

  const scored = legendsArr
    .map((legend) => {
      const title = normalizeLegendName(getLegendTitle(legend));
      let score = 0;

      if (title === wanted) score = 3;
      else if (wanted.length >= 2 && (title.startsWith(wanted) || title.endsWith(wanted))) score = 2;
      else if (title.length >= 2 && (wanted.startsWith(title) || wanted.endsWith(title))) score = 1;

      return { legend, score };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score);

  return scored[0]?.legend || null;
}

function getMatchupLegends(matchup, currentDeckLegend = null) {
  const ids = getMatchupLegendIds(matchup);
  const names = Array.isArray(matchup?.legendNames)
    ? matchup.legendNames
    : matchup?.legendName
      ? [matchup.legendName]
      : [];
  const found = [];

  const addLegend = (legend) => {
    if (legend && !found.some((item) => item.id === legend.id)) {
      found.push(legend);
    }
  };

  // Prefer the current database IDs when they still resolve.
  for (const id of ids) {
    addLegend(legendsArr.find((legend) => String(legend.id) === String(id)));
  }

  // Names remain stable if the card source changes its internal IDs.
  for (const name of names) {
    const wanted = normalizeLegendName(name);
    if (!wanted) continue;

    addLegend(
      legendsArr.find(
        (legend) =>
          normalizeLegendName(legend.cleanName) === wanted ||
          normalizeLegendName(legend.name) === wanted ||
          normalizeLegendName(getLegendTitle(legend)) === wanted
      )
    );
  }

  // Legacy matchups from the old API contain only obsolete IDs. Recover
  // those rows from labels like "Irelia", "Yi", "Rek'Sai", and "Kha".
  if (!found.length) {
    if (normalizeLegendName(matchup?.deckName) === "mirror") {
      addLegend(currentDeckLegend);
    } else {
      addLegend(findLegendFromMatchupName(matchup?.deckName));
    }
  }

  return found;
}

function getGoingSecondPlan(matchup) {
  const plan = matchup?.goingSecond;

  return {
    out: Array.isArray(plan?.out)
      ? plan.out
      : Array.isArray(matchup?.goingSecondOut)
        ? matchup.goingSecondOut
        : [],
    in: Array.isArray(plan?.in)
      ? plan.in
      : Array.isArray(matchup?.goingSecondIn)
        ? matchup.goingSecondIn
        : [],
  };
}

function hasGoingSecondPlan(matchup) {
  const plan = getGoingSecondPlan(matchup);
  return plan.out.length > 0 || plan.in.length > 0;
}

function LegendMiniCard({ legend, fallback = "?", matchupType = "Even Matchup", w = 28, h = 39 }) {
  const title = getLegendFullName(legend);
  const tone = MATCHUP_COLOR[matchupType];

  return (
    <CardImage
      imageUrl={legend?.imageUrl || null}
      label={title || fallback}
      title={title}
      w={w}
      h={h}
      border={`1px solid ${tone ? `${tone}66` : COLOR.borderSubtle}`}
      fallbackColor={tone || COLOR.ember}
    />
  );
}

function LegendImageStrip({ legends, fallback, matchupType, cardWidth = 27, cardHeight = 38, maxWidth = 125 }) {
  const cards = legends?.length ? legends : [];

  if (!cards.length) {
    return <LegendMiniCard fallback={fallback} matchupType={matchupType} w={cardWidth} h={cardHeight} />;
  }

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: SPACE.xs,
        flexWrap: "wrap",
        maxWidth,
        flexShrink: 0,
      }}
    >
      {cards.map((leg) => (
        <LegendMiniCard key={leg.id} legend={leg} fallback={fallback} matchupType={matchupType} w={cardWidth} h={cardHeight} />
      ))}
    </div>
  );
}

function LegendDropdown({ value, onChange, placeholder = "Select legend...", multiple = false }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [local, setLocal] = useState(legendsArr);
  const ref = useRef(null);

  useEffect(() => {
    if (legendsArr.length) {
      setLocal(legendsArr);
      return;
    }
    const t = setInterval(() => {
      if (legendsArr.length) {
        setLocal([...legendsArr]);
        clearInterval(t);
      }
    }, 400);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!open) return;
    const handler = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  const filtered = search
    ? local.filter((legend) =>
        getLegendFullName(legend).toLowerCase().includes(search.toLowerCase())
      )
    : local;

  const selectedIds = multiple
    ? Array.isArray(value)
      ? value.filter(Boolean)
      : value
        ? [value]
        : []
    : value
      ? [value]
      : [];

  const selectedIdSet = new Set(selectedIds);
  const selected = selectedIds.map((id) => local.find((l) => l.id === id)).filter(Boolean);

  const clearSelection = () => {
    onChange(multiple ? [] : null);
    setSearch("");
    if (!multiple) setOpen(false);
  };

  const toggleLegend = (id) => {
    if (!multiple) {
      onChange(id);
      setOpen(false);
      setSearch("");
      return;
    }

    if (selectedIdSet.has(id)) onChange(selectedIds.filter((x) => x !== id));
    else onChange([...selectedIds, id]);
  };

  return (
    <div ref={ref} style={{ position: "relative" }}>
      <div
        onClick={() => setOpen((o) => !o)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: SPACE.md,
          cursor: "pointer",
          background: "rgba(255,255,255,0.045)",
          border: `1px solid ${open ? "rgba(255,120,60,0.55)" : "rgba(255,255,255,0.09)"}`,
          borderRadius: RADIUS.md,
          padding: `${SPACE.sm}px ${SPACE.md}px`,
          userSelect: "none",
          transition: "border-color 0.15s",
        }}
      >
        {selected.length > 0 ? (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: SPACE.xs, flexShrink: 0 }}>
              {selected.slice(0, 3).map((leg) => (
                <div
                  key={leg.id}
                  style={{
                    width: multiple ? 24 : 28,
                    height: multiple ? 34 : 39,
                    borderRadius: RADIUS.sm,
                    overflow: "hidden",
                    flexShrink: 0,
                    border: "1px solid rgba(255,120,60,0.35)",
                    background: COLOR.cardBg,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {leg.imageUrl ? (
                    <img
                      src={proxiedImageUrl(leg.imageUrl)}
                      alt={leg.name}
                      style={{ width: "100%", height: "100%", objectFit: "cover", objectPosition: "top" }}
                    />
                  ) : (
                    <span style={{ fontSize: FONT.sm, color: COLOR.ember, fontWeight: 700 }}>{leg.name.charAt(0)}</span>
                  )}
                </div>
              ))}
              {selected.length > 3 && (
                <span style={{ color: COLOR.ember, fontSize: FONT.sm, fontFamily: FONT_FAMILY.display, fontWeight: 700 }}>
                  +{selected.length - 3}
                </span>
              )}
            </div>

            <div style={{ flex: 1, minWidth: 0 }}>
              <div
                style={{
                  fontSize: FONT.base,
                  color: COLOR.text,
                  fontFamily: FONT_FAMILY.display,
                  fontWeight: 700,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {multiple && selected.length > 1 ? `${selected.length} legends selected` : getLegendTitle(selected[0])}
              </div>
              <div
                style={{
                  fontSize: FONT.xs,
                  color: COLOR.textSubtle,
                  fontFamily: FONT_FAMILY.display,
                  marginTop: 1,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {multiple
                  ? selected.length > 1
                    ? selected.map(getLegendFullName).join(" / ")
                    : getLegendSubtitle(selected[0])
                  : getLegendSubtitle(selected[0]) || selected[0]?.domain?.join(" / ") || ""}
              </div>
            </div>
          </>
        ) : (
          <span style={{ flex: 1, fontSize: FONT.base, color: COLOR.textFaint, fontFamily: FONT_FAMILY.display }}>{placeholder}</span>
        )}
        <span style={{ color: COLOR.textFaint, fontSize: FONT.xs, flexShrink: 0 }}>{open ? "▲" : "▼"}</span>
      </div>

      {open && (
        <div
          style={{
            position: "absolute",
            top: "calc(100% + 5px)",
            left: 0,
            right: 0,
            zIndex: 1000,
            background: COLOR.cardBg,
            border: "1px solid rgba(255,120,60,0.28)",
            borderRadius: RADIUS.md,
            boxShadow: "0 12px 40px rgba(0,0,0,0.85)",
            display: "flex",
            flexDirection: "column",
            maxHeight: 320,
            overflow: "hidden",
          }}
        >
          <div style={{ padding: `${SPACE.md}px ${SPACE.md}px`, borderBottom: "1px solid rgba(255,255,255,0.055)" }}>
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search legends..."
              autoFocus
              onClick={(e) => e.stopPropagation()}
              style={{ ...IS, padding: `${SPACE.xs}px ${SPACE.md}px`, fontSize: FONT.md }}
            />
            {multiple && (
              <div style={{ fontSize: FONT.xs, color: COLOR.textSubtle, fontFamily: FONT_FAMILY.display, marginTop: SPACE.sm, lineHeight: 1.35 }}>
                Click multiple legends to add them to this one matchup entry. Click a selected legend again to remove it.
              </div>
            )}
          </div>

          <div style={{ overflowY: "auto", flex: 1 }}>
            <div
              onClick={clearSelection}
              style={{
                padding: `${SPACE.sm}px ${SPACE.lg}px`,
                cursor: "pointer",
                fontSize: FONT.md,
                color: COLOR.textFaint,
                fontFamily: FONT_FAMILY.display,
                fontStyle: "italic",
                borderBottom: "1px solid rgba(255,255,255,0.04)",
                background: "rgba(255,255,255,0.015)",
              }}
            >
              {multiple ? "— Clear legends —" : "— No legend —"}
            </div>

            {filtered.length === 0 && (
              <div
                style={{
                  padding: "14px",
                  textAlign: "center",
                  fontSize: FONT.md,
                  color: COLOR.textFaint,
                  fontFamily: FONT_FAMILY.display,
                }}
              >
                No legends found
              </div>
            )}

            {filtered.map((leg) => {
              const isSel = selectedIdSet.has(leg.id);
              return (
                <div
                  key={leg.id}
                  onClick={() => toggleLegend(leg.id)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: SPACE.md,
                    padding: `${SPACE.sm}px ${SPACE.lg}px`,
                    cursor: "pointer",
                    borderBottom: "1px solid rgba(255,255,255,0.03)",
                    background: isSel ? "rgba(255,80,30,0.11)" : "transparent",
                    transition: "background 0.1s",
                  }}
                  onMouseEnter={(e) => {
                    if (!isSel) e.currentTarget.style.background = "rgba(255,255,255,0.048)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = isSel ? "rgba(255,80,30,0.11)" : "transparent";
                  }}
                >
                  <div
                    style={{
                      width: 32,
                      height: 45,
                      borderRadius: RADIUS.sm,
                      overflow: "hidden",
                      flexShrink: 0,
                      border: "1px solid rgba(255,120,60,0.22)",
                      background: COLOR.cardBg,
                    }}
                  >
                    {leg.imageUrl ? (
                      <img
                        src={proxiedImageUrl(leg.imageUrl)}
                        alt={leg.name}
                        style={{ width: "100%", height: "100%", objectFit: "cover", objectPosition: "top" }}
                      />
                    ) : (
                      <div
                        style={{
                          width: "100%",
                          height: "100%",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          fontSize: FONT.lg,
                          color: COLOR.ember,
                          fontWeight: 700,
                          fontFamily: FONT_FAMILY.display,
                        }}
                      >
                        {leg.name.charAt(0)}
                      </div>
                    )}
                  </div>

                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        fontSize: FONT.md,
                        color: COLOR.text,
                        fontFamily: FONT_FAMILY.display,
                        fontWeight: 700,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {getLegendTitle(leg)}
                    </div>
                    {getLegendSubtitle(leg) && getLegendSubtitle(leg) !== getLegendTitle(leg) && (
                      <div style={{ fontSize: FONT.xs, color: COLOR.textFaint, fontFamily: FONT_FAMILY.display }}>
                        {getLegendSubtitle(leg)}
                      </div>
                    )}
                    <div style={{ fontSize: FONT.xs, color: COLOR.textSubtle, fontFamily: FONT_FAMILY.display, marginTop: 1 }}>
                      {leg.domain?.join(" · ") || ""}
                      {leg.rarity && <span style={{ marginLeft: 6, opacity: 0.6 }}>{leg.rarity}</span>}
                    </div>
                  </div>

                  {isSel && <span style={{ color: COLOR.ember, fontSize: FONT.lg, flexShrink: 0 }}>✓</span>}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

// ── CARD SELECTOR ──────────────────────────────────────────────────────────
function CardSelector({ cards, label, selected, onChange, theme }) {
  const counts = {};
  cards.forEach((c) => {
    counts[c] = (counts[c] || 0) + 1;
  });
  const unique = [...new Set(cards)];
  const isOut = label === "OUT";
  const activeCol = isOut ? COLOR.out : COLOR.in;
  const activeBg = isOut ? "rgba(220,60,60,0.09)" : "rgba(60,200,120,0.09)";
  const activeBord = isOut ? "#c0392b40" : "#27ae6040";

  const toggle = (card, dir) => {
    const ex = selected.find((s) => s.name === card);
    const max = counts[card] || 3;
    if (dir === "up") {
      if (!ex) onChange([...selected, { name: card, count: 1 }]);
      else if (ex.count < max) onChange(selected.map((s) => (s.name === card ? { ...s, count: s.count + 1 } : s)));
    } else {
      if (!ex) return;
      if (ex.count <= 1) onChange(selected.filter((s) => s.name !== card));
      else onChange(selected.map((s) => (s.name === card ? { ...s, count: s.count - 1 } : s)));
    }
  };

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: SPACE.sm }}>
        <div
          style={{
            fontSize: FONT.sm,
            color: activeCol,
            fontFamily: FONT_FAMILY.display,
            textTransform: "uppercase",
            letterSpacing: 0.5,
            fontWeight: 700,
          }}
        >
          {label}
        </div>
        <div style={{ fontSize: FONT.xs, color: COLOR.textFaint, fontFamily: FONT_FAMILY.display }}>
          {selected.reduce((s, c) => s + c.count, 0)} / {cards.length} selected
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: SPACE.xs }}>
        {unique.map((card) => {
          const sel = selected.find((s) => s.name === card);
          const selCount = sel ? sel.count : 0;
          const deckCount = counts[card];
          const pct = deckCount > 0 ? selCount / deckCount : 0;

          return (
            <div
              key={card}
              style={{
                display: "flex",
                alignItems: "center",
                gap: SPACE.md,
                position: "relative",
                overflow: "hidden",
                background: selCount > 0 ? activeBg : "rgba(255,255,255,0.022)",
                border: `1px solid ${selCount > 0 ? activeBord : "rgba(255,255,255,0.055)"}`,
                borderRadius: RADIUS.md,
                padding: `${SPACE.xs}px ${SPACE.md}px`,
              }}
            >
              {selCount > 0 && (
                <div
                  style={{
                    position: "absolute",
                    left: 0,
                    top: 0,
                    bottom: 0,
                    width: `${pct * 100}%`,
                    background: isOut ? "rgba(220,60,60,0.06)" : "rgba(60,200,120,0.06)",
                    transition: "width 0.2s",
                    pointerEvents: "none",
                  }}
                />
              )}

              <CardImage name={card} w={26} h={36} />
              <span
                style={{
                  flex: 1,
                  fontFamily: FONT_FAMILY.display,
                  fontSize: FONT.sm,
                  color: selCount > 0 ? COLOR.text : COLOR.textFaint,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  position: "relative",
                }}
              >
                {card.split(",")[0]}
              </span>

              <span
                style={{
                  fontSize: FONT.xs,
                  color: COLOR.textSubtle,
                  fontFamily: FONT_FAMILY.display,
                  background: "rgba(255,255,255,0.05)",
                  border: `1px solid ${COLOR.borderSubtle}`,
                  borderRadius: RADIUS.sm,
                  padding: `1px ${SPACE.xs}px`,
                  flexShrink: 0,
                  position: "relative",
                }}
                title={`${deckCount} in deck`}
              >
                {deckCount} in deck
              </span>

              {selCount > 0 && (
                <span
                  style={{
                    fontSize: FONT.sm,
                    color: activeCol,
                    fontWeight: 700,
                    minWidth: 18,
                    textAlign: "center",
                    position: "relative",
                    flexShrink: 0,
                  }}
                >
                  {selCount}×
                </span>
              )}

              <div style={{ display: "flex", gap: SPACE.xxs, position: "relative" }}>
                <button onClick={() => toggle(card, "down")} style={{ ...MINIBTN, color: COLOR.tough }}>
                  −
                </button>
                <button
                  onClick={() => toggle(card, "up")}
                  style={{
                    ...MINIBTN,
                    color: COLOR.in,
                    opacity: selCount >= deckCount ? 0.3 : 1,
                    cursor: selCount >= deckCount ? "not-allowed" : "pointer",
                  }}
                >
                  +
                </button>
              </div>
            </div>
          );
        })}

        {unique.length === 0 && (
          <div style={{ fontSize: FONT.sm, color: COLOR.textFaint, fontStyle: "italic", padding: `${SPACE.xs}px 0`, fontFamily: FONT_FAMILY.display }}>
            No cards in this section
          </div>
        )}
      </div>
    </div>
  );
}

const MINIBTN = {
  background: COLOR.surface,
  border: `1px solid ${COLOR.borderSubtle}`,
  borderRadius: RADIUS.sm,
  cursor: "pointer",
  width: 20,
  height: 20,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  fontSize: FONT.lg,
  lineHeight: 1,
  padding: 0,
  fontWeight: 700,
};

// ── MATCHUP EDITOR ─────────────────────────────────────────────────────────
function MatchupEditor({ mainDeck, sideboard, onSave, onCancel, initial, currentDeckLegend, theme }) {
  const resolvedInitialLegendIds = getMatchupLegends(initial, currentDeckLegend).map((legend) => legend.id);
  const storedInitialLegendIds = getMatchupLegendIds(initial);
  const initialGoingSecond = getGoingSecondPlan(initial);
  const initialLegendIds = resolvedInitialLegendIds.length > 0
    ? resolvedInitialLegendIds
    : storedInitialLegendIds;
  const [deckName, setDeckName] = useState(initial?.deckName || "");
  const [legendIds, setLegendIds] = useState(initialLegendIds);
  const [type, setType] = useState(initial?.type || "Even Matchup");
  const [notes, setNotes] = useState(initial?.notes || "");
  const [out, setOut] = useState(initial?.out || []);
  const [ins, setIns] = useState(initial?.in || []);
  const [includeGoingSecond, setIncludeGoingSecond] = useState(
    initial?.goingSecond?.enabled === true || hasGoingSecondPlan(initial)
  );
  const [goingSecondOut, setGoingSecondOut] = useState(initialGoingSecond.out);
  const [goingSecondIn, setGoingSecondIn] = useState(initialGoingSecond.in);
  const autoDeckNameRef = useRef("");

  const T = theme || {};
  const selectedLegends = legendIds.map((id) => legendsArr.find((l) => l.id === id)).filter(Boolean);

  const handleLegendSelection = (nextValue) => {
    const nextIds = Array.isArray(nextValue) ? nextValue : nextValue ? [nextValue] : [];
    setLegendIds(nextIds);

    const selected = nextIds
      .map((id) => legendsArr.find((legend) => String(legend.id) === String(id)))
      .filter(Boolean);
    const currentName = deckName.trim();
    const canAutoName =
      !currentName ||
      /^(opponent|matchup|unknown)$/i.test(currentName) ||
      currentName === autoDeckNameRef.current;

    if (!canAutoName || !selected.length) return;

    const nextName = selected.map(getLegendTitle).join(" / ");
    autoDeckNameRef.current = nextName;
    setDeckName(nextName);
  };

  return (
    <div
      style={{
        background: COLOR.panel,
        border: `1px solid ${COLOR.borderStrong}`,
        borderRadius: RADIUS.xl,
        padding: SPACE.xxl,
        marginBottom: SPACE.xl,
        boxShadow: `0 0 0 4px ${T.glow || "transparent"}`,
      }}
    >
      <div style={{ fontSize: FONT.xl, color: COLOR.text, fontWeight: 700, letterSpacing: -0.2, marginBottom: SPACE.xl }}>
        {initial ? "Edit matchup plan" : "New matchup plan"}
      </div>
      <div className="matchup-editor-top" style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) 300px", gap: SPACE.xxl, marginBottom: SPACE.xl }}>
        <div style={{ display: "flex", flexDirection: "column", gap: SPACE.lg }}>
          <div>
            <label style={LS}>Deck Name</label>
            <input
              value={deckName}
              onChange={(e) => {
                autoDeckNameRef.current = "";
                setDeckName(e.target.value);
              }}
              placeholder="e.g. Classic Kai'Sa"
              style={{ ...IS, borderColor: T.border || "rgba(255,255,255,0.09)" }}
            />
          </div>
          <div>
            <label style={LS}>Opponent Legends — multi-select</label>
            <LegendDropdown
              value={legendIds}
              onChange={handleLegendSelection}
              placeholder="Click to select one or more legends..."
              multiple
            />
            <div style={{ fontSize: FONT.xs, color: COLOR.textSubtle, fontFamily: FONT_FAMILY.display, marginTop: SPACE.xs, lineHeight: 1.4 }}>
              Multi-select: click several legends in the dropdown. Selected legends show ✓. Use Deck Name as the shared group name.
            </div>
          </div>
          <div>
            <label style={LS}>Matchup Type</label>
            <select
              value={type}
              onChange={(e) => setType(e.target.value)}
              style={{ ...IS, borderColor: T.border || "rgba(255,255,255,0.09)" }}
            >
              {MATCHUP_TYPES.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
          </div>
          <div>
            <label style={LS}>Notes (optional)</label>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={3}
              placeholder="Key notes about this matchup..."
              style={{
                ...IS,
                resize: "vertical",
                fontFamily: FONT_FAMILY.body,
                lineHeight: 1.65,
                fontSize: FONT.md,
                borderColor: T.border || "rgba(255,255,255,0.09)",
              }}
            />
          </div>
        </div>

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: SPACE.md,
            background: "rgba(0,0,0,0.22)",
            borderRadius: RADIUS.lg,
            border: `1px solid ${T.borderBright || COLOR.borderSubtle}`,
            padding: SPACE.xl,
            boxShadow: "inset 0 1px 18px rgba(0,0,0,0.3)",
          }}
        >
          {selectedLegends.length > 0 ? (
            <>
              <div style={{ display: "flex", justifyContent: "center", gap: SPACE.sm, flexWrap: "wrap" }}>
                {selectedLegends.slice(0, 4).map((leg) => (
                  <CardImage framed
                    key={leg.id}
                    name={leg.name}
                    wantedType="Legend"
                    w={selectedLegends.length === 1 ? 132 : 84}
                    h={selectedLegends.length === 1 ? 185 : 118}
                  />
                ))}
              </div>
              <div style={{ textAlign: "center" }}>
                <div style={{ fontSize: FONT.lg, color: COLOR.text, fontFamily: FONT_FAMILY.display, fontWeight: 700 }}>
                  {selectedLegends.length === 1 ? getLegendTitle(selectedLegends[0]) : `${selectedLegends.length} Legends`}
                </div>
                <div style={{ fontSize: FONT.sm, color: COLOR.textMuted, fontFamily: FONT_FAMILY.display, marginTop: SPACE.xxs, lineHeight: 1.4 }}>
                  {selectedLegends.length === 1
                    ? getLegendSubtitle(selectedLegends[0])
                    : selectedLegends.map(getLegendFullName).join(" / ")}
                </div>
                {selectedLegends.length > 4 && (
                  <div style={{ fontSize: FONT.xs, color: T.accent || COLOR.textFaint, fontFamily: FONT_FAMILY.display, marginTop: SPACE.xxs }}>
                    +{selectedLegends.length - 4} more
                  </div>
                )}
              </div>
            </>
          ) : (
            <div style={{ textAlign: "center", color: COLOR.textFaint }}>
              <div style={{ fontSize: FONT.display, marginBottom: SPACE.md }}>🃏</div>
              <div style={{ fontSize: FONT.sm, fontFamily: FONT_FAMILY.display, lineHeight: 1.5 }}>
                Select one or more legends to preview
              </div>
            </div>
          )}
        </div>
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: SPACE.md,
          marginBottom: SPACE.md,
          padding: `0 ${SPACE.xxs}px`,
        }}
      >
        <span style={{ fontSize: FONT.sm, color: COLOR.textSoft, letterSpacing: 0.5, textTransform: "uppercase", fontWeight: 700 }}>
          Going first / default plan
        </span>
        <span style={{ fontSize: FONT.xs, color: COLOR.textFaint, fontFamily: FONT_FAMILY.body }}>
          Used unless a second plan is added below
        </span>
      </div>

      <div className="matchup-editor-swaps" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: SPACE.xl, marginBottom: SPACE.xl, maxHeight: 470, overflowY: "auto" }}>
        <div style={{ padding: SPACE.lg, borderRadius: RADIUS.lg, background: "rgba(220,60,60,0.045)", border: "1px solid rgba(220,60,60,0.13)" }}>
          <div
            style={{
              fontSize: FONT.sm,
              color: COLOR.out,
              marginBottom: SPACE.md,
              fontFamily: FONT_FAMILY.display,
              textTransform: "uppercase",
              letterSpacing: 0.5,
            }}
          >
            Take OUT (from Main Deck)
          </div>
          <CardSelector cards={expandCards(mainDeck)} label="OUT" selected={out} onChange={setOut} theme={T} />
        </div>
        <div>
          <div
            style={{
              fontSize: FONT.sm,
              color: COLOR.in,
              marginBottom: SPACE.md,
              fontFamily: FONT_FAMILY.display,
              textTransform: "uppercase",
              letterSpacing: 0.5,
            }}
          >
            Bring IN (from Sideboard)
          </div>
          <CardSelector cards={expandCards(sideboard)} label="IN" selected={ins} onChange={setIns} theme={T} />
        </div>
      </div>

      <button
        type="button"
        onClick={() => setIncludeGoingSecond((value) => !value)}
        aria-expanded={includeGoingSecond}
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          gap: SPACE.md,
          marginBottom: includeGoingSecond ? 10 : 18,
          padding: `${SPACE.md}px ${SPACE.lg}px`,
          textAlign: "left",
          cursor: "pointer",
          color: includeGoingSecond ? COLOR.text : COLOR.textMuted,
          background: includeGoingSecond ? `${T.glow || COLOR.surface}` : "rgba(255,255,255,0.025)",
          border: `1px solid ${includeGoingSecond ? T.borderBright || "rgba(255,255,255,0.18)" : T.border || COLOR.borderSubtle}`,
          borderRadius: RADIUS.md,
          fontFamily: FONT_FAMILY.display,
        }}
      >
        <span
          style={{
            width: 17,
            height: 17,
            borderRadius: RADIUS.sm,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
            fontSize: FONT.sm,
            color: COLOR.text,
            background: includeGoingSecond ? T.gradient || "#8b0000" : COLOR.surface,
            border: `1px solid ${includeGoingSecond ? T.borderBright || COLOR.textSubtle : "rgba(255,255,255,0.12)"}`,
          }}
        >
          {includeGoingSecond ? "✓" : ""}
        </span>
        <span style={{ flex: 1 }}>
          <span style={{ display: "block", fontSize: FONT.md, fontWeight: 600 }}>
            Add a different plan when going second
          </span>
          <span style={{ display: "block", marginTop: SPACE.xxs, fontSize: FONT.xs, color: COLOR.textSubtle, fontFamily: FONT_FAMILY.body, fontWeight: 400 }}>
            Optional — leave this off when the same swaps work either way.
          </span>
        </span>
        <span style={{ color: T.accent || COLOR.textMuted, fontSize: FONT.base }}>{includeGoingSecond ? "−" : "+"}</span>
      </button>

      {includeGoingSecond && (
        <div
          style={{
            marginBottom: SPACE.xl,
            padding: SPACE.lg,
            borderRadius: RADIUS.lg,
            background: "rgba(255,255,255,0.018)",
            border: `1px solid ${T.border || COLOR.borderSubtle}`,
          }}
        >
          <div style={{ marginBottom: SPACE.md, fontSize: FONT.sm, color: T.accent || COLOR.gold, letterSpacing: 0.5, textTransform: "uppercase", fontWeight: 700 }}>
            Going second
          </div>
          <div className="matchup-editor-swaps" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: SPACE.xl }}>
            <CardSelector cards={expandCards(mainDeck)} label="OUT" selected={goingSecondOut} onChange={setGoingSecondOut} theme={T} />
            <CardSelector cards={expandCards(sideboard)} label="IN" selected={goingSecondIn} onChange={setGoingSecondIn} theme={T} />
          </div>
        </div>
      )}

      <div style={{ display: "flex", gap: SPACE.md, justifyContent: "flex-end" }}>
        <button
          onClick={onCancel}
          style={{ ...BS, background: "rgba(255,255,255,0.06)", border: "1px solid rgba(255,255,255,0.12)" }}
        >
          Cancel
        </button>
        <button
          onClick={() => {
            const selected = legendIds
              .map((id) => legendsArr.find((legend) => String(legend.id) === String(id)))
              .filter(Boolean);

            onSave({
              deckName,
              legendId: legendIds[0] || null,
              legendIds,
              legendName: selected[0]?.cleanName || selected[0]?.name || null,
              legendNames: selected.map((legend) => legend.cleanName || legend.name),
              type,
              notes,
              out,
              in: ins,
              goingSecond: includeGoingSecond
                ? { enabled: true, out: goingSecondOut, in: goingSecondIn }
                : null,
            });
          }}
          style={{
            ...BS,
            background: T.gradient || "linear-gradient(135deg,#8b0000,#c0392b)",
            boxShadow: "inset 0 1px 0 rgba(255,255,255,0.18)",
          }}
        >
          Save matchup
        </button>
      </div>
    </div>
  );
}

// ── MATCHUP ROW ────────────────────────────────────────────────────────────
// Shared by the editor table ("editor": edit/delete buttons, responsive
// class names) and the exported guide ("preview": notes, fixed width).
const MATCHUP_ROW_VARIANTS = {
  editor: { columns: "320px 1fr 1fr", legendW: 36, legendH: 50, stripMax: 168, minHeight: 82 },
  preview: { columns: "310px 1fr 1fr", legendW: 34, legendH: 48, stripMax: 156, minHeight: 80 },
};

const swapCellStyle = (T, withDivider) => ({
  padding: `${SPACE.lg}px ${SPACE.md}px`,
  display: "flex",
  flexWrap: "wrap",
  gap: SPACE.sm,
  alignContent: "center",
  alignItems: "center",
  borderLeft: withDivider ? `1px solid ${COLOR.borderFaint}` : undefined,
});

const iconButtonStyle = (tint) => ({
  width: 30,
  height: 30,
  display: "grid",
  placeItems: "center",
  background: COLOR.surface,
  border: `1px solid ${COLOR.borderSubtle}`,
  borderRadius: RADIUS.md,
  cursor: "pointer",
  padding: 0,
  color: tint,
});

function Icon({ name, size = 15 }) {
  if (name === "discord") {
    // Discord logo, from Simple Icons (CC0).
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z" />
      </svg>
    );
  }
  const paths = {
    edit: "M4 20h4L18.5 9.5a2.12 2.12 0 0 0-3-3L5 17v3z M13.5 6.5l3 3",
    trash: "M4 7h16 M10 11v6 M14 11v6 M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-12 M9 7V4h6v3",
    save: "M5 3h11l3 3v13a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V3z M8 3v5h7V3 M8 21v-7h8v7",
  };
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  );
}

function MatchupTableHeader({ theme, variant = "editor" }) {
  const T = theme || {};
  const { columns } = MATCHUP_ROW_VARIANTS[variant];
  const label = { fontSize: FONT.xs, fontWeight: 600, letterSpacing: 0.4, textTransform: "uppercase", padding: `${SPACE.md}px ${SPACE.lg}px` };

  return (
    <div
      className={variant === "editor" ? "matchup-table-head" : undefined}
      style={{
        display: "grid",
        gridTemplateColumns: columns,
        borderBottom: `1px solid ${COLOR.borderSubtle}`,
        background: "rgba(255,255,255,0.02)",
      }}
    >
      <div style={{ ...label, color: COLOR.textSubtle }}>{variant === "editor" ? "Matchup" : ""}</div>
      <div style={{ ...label, color: COLOR.out }}>Take out</div>
      <div style={{ ...label, color: COLOR.in, borderLeft: `1px solid ${COLOR.borderFaint}` }}>Bring in</div>
    </div>
  );
}

function SwapBadges({ cards, isOut }) {
  return (cards || []).map((card, index) => (
    <Badge key={`${card.name}-${index}`} name={card.name} count={card.count} isOut={isOut} />
  ));
}

function MatchupRow({ m, idx, onEdit, onDelete, currentDeckLegend, theme, variant = "editor" }) {
  const T = theme || {};
  const isEditor = variant === "editor";
  const cfg = MATCHUP_ROW_VARIANTS[variant];
  const matchupLegends = getMatchupLegends(m, currentDeckLegend);
  const legendLabel = matchupLegends.map(getLegendTitle).join(" / ");
  const goingSecond = getGoingSecondPlan(m);
  const showGoingSecond = hasGoingSecondPlan(m);
  const divider = `1px solid ${COLOR.borderFaint}`;
  const ellipsis = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };

  const rowBg = isEditor
    ? "transparent"
    : idx % 2 === 0
      ? "rgba(255,255,255,0.012)"
      : "transparent";

  return (
    <div
      className={isEditor ? "matchup-row" : undefined}
      style={{
        display: "grid",
        gridTemplateColumns: cfg.columns,
        borderBottom: divider,
        borderLeft: `3px solid ${MATCHUP_COLOR[m.type] || T.accent || COLOR.textSubtle}`,
        background: rowBg,
        minHeight: cfg.minHeight,
      }}
    >
      <div style={{ padding: `${SPACE.lg}px ${SPACE.lg}px`, display: "flex", alignItems: "center", gap: SPACE.lg }}>
        <LegendImageStrip
          legends={matchupLegends}
          fallback={m.deckName || "?"}
          matchupType={m.type}
          cardWidth={cfg.legendW}
          cardHeight={cfg.legendH}
          maxWidth={cfg.stripMax}
        />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: FONT.lg, color: COLOR.text, fontFamily: FONT_FAMILY.display, fontWeight: 700, ...ellipsis }}>
            {m.deckName || "Opponent"}
          </div>
          {matchupLegends.length > 0 && (
            <div
              style={{ fontSize: FONT.sm, color: COLOR.textMuted, fontFamily: FONT_FAMILY.display, marginTop: 1, ...ellipsis }}
              title={legendLabel}
            >
              {legendLabel}
            </div>
          )}
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              marginTop: SPACE.xs,
              padding: `1px ${SPACE.sm}px`,
              borderRadius: RADIUS.pill,
              fontSize: FONT.xs,
              fontWeight: 500,
              color: MATCHUP_COLOR[m.type],
              background: `${MATCHUP_COLOR[m.type] || "#888888"}1a`,
            }}
          >
            <span style={{ width: 6, height: 6, borderRadius: "50%", background: "currentColor" }} />
            {String(m.type || "").replace(/ Matchup$/, "")}
          </div>
          {!isEditor && m.notes && (
            <div style={{ fontSize: FONT.sm, color: COLOR.textMuted, fontFamily: FONT_FAMILY.body, marginTop: SPACE.xs, lineHeight: 1.4 }}>
              {m.notes}
            </div>
          )}
        </div>
      </div>

      <div style={swapCellStyle(T, false)}>
        <SwapBadges cards={m.out} isOut />
      </div>

      <div style={swapCellStyle(T, true)}>
        <SwapBadges cards={m.in} isOut={false} />
        {isEditor && (
          <div style={{ marginLeft: "auto", display: "flex", gap: SPACE.xs, alignSelf: "center" }}>
            <button onClick={() => onEdit(idx)} title="Edit matchup" aria-label="Edit matchup" style={iconButtonStyle(COLOR.textSoft)}>
              <Icon name="edit" />
            </button>
            <button onClick={() => onDelete(idx)} title="Delete matchup" aria-label="Delete matchup" style={iconButtonStyle(COLOR.dangerText)}>
              <Icon name="trash" />
            </button>
          </div>
        )}
      </div>

      {showGoingSecond && (
        <div
          className={isEditor ? "matchup-second-row" : undefined}
          style={{
            gridColumn: "1 / -1",
            display: "grid",
            gridTemplateColumns: cfg.columns,
            borderTop: divider,
            background: "rgba(255,255,255,0.018)",
          }}
        >
          <div style={{ padding: `${SPACE.md}px ${SPACE.lg}px`, display: "flex", alignItems: "center", gap: SPACE.md }}>
            <span style={{ color: T.accent || COLOR.gold, fontSize: FONT.xs, fontWeight: 700, letterSpacing: 0.5, textTransform: "uppercase" }}>
              Going second
            </span>
            {isEditor && (
              <span style={{ color: COLOR.textFaint, fontSize: FONT.xs, fontFamily: FONT_FAMILY.body }}>alternate plan</span>
            )}
          </div>
          <div style={{ ...swapCellStyle(T, false), padding: `${SPACE.sm}px ${SPACE.md}px` }}>
            <SwapBadges cards={goingSecond.out} isOut />
          </div>
          <div style={{ ...swapCellStyle(T, true), padding: `${SPACE.sm}px ${SPACE.md}px` }}>
            <SwapBadges cards={goingSecond.in} isOut={false} />
          </div>
        </div>
      )}
    </div>
  );
}

// ── GUIDE PREVIEW / PRINT ─────────────────────────────────────────────────
function PrintCardBadge({ card, isOut = false }) {
  if (!card?.name || !card?.count) return null;

  return (
    <div className={`print-badge ${isOut ? "is-out" : "is-in"}`}>
      <CardImage
        name={card.name}
        w={18}
        h={25}
        radius={3}
        border="1px solid rgba(0,0,0,0.12)"
      />
      <div className="print-badge-copy">
        <span className="print-badge-count">{card.count}×</span>
        <span className="print-badge-name">{card.name}</span>
      </div>
    </div>
  );
}

function PrintCardGroup({ title, cards, isOut = false }) {
  const list = Array.isArray(cards) ? cards.filter((c) => c?.name && c?.count) : [];

  return (
    <div className={`print-card-group ${isOut ? "is-out" : "is-in"}`}>
      <div className="print-card-group-title">{title}</div>

      {list.length ? (
        <div className="print-card-list">
          {list.map((card, i) => (
            <PrintCardBadge key={`${card.name}-${i}`} card={card} isOut={isOut} />
          ))}
        </div>
      ) : (
        <div className="print-card-list-empty">— No changes —</div>
      )}
    </div>
  );
}

function PrintMatchupCard({ matchup, idx, currentDeckLegend }) {
  const legends = getMatchupLegends(matchup, currentDeckLegend);
  const legendLabel = legends.map(getLegendTitle).join(" / ");
  const opponent = matchup.deckName || legendLabel || `Matchup ${idx + 1}`;
  const secondary = matchup.deckName && legendLabel ? legendLabel : "";
  const tone = MATCHUP_COLOR[matchup.type] || COLOR.textMuted;
  const goingSecond = getGoingSecondPlan(matchup);
  const showGoingSecond = hasGoingSecondPlan(matchup);

  return (
    <article className="print-matchup-card" style={{ borderLeft: `4px solid ${tone}` }}>
      <div className="print-matchup-head">
        <div className="print-matchup-identity">
          {legends.length > 0 ? (
            <div className="print-legend-strip">
              <LegendImageStrip
                legends={legends}
                fallback={opponent}
                matchupType={matchup.type}
                cardWidth={18}
                cardHeight={25}
                maxWidth={120}
              />
            </div>
          ) : (
            <div className="print-legend-fallback">⚔</div>
          )}

          <div className="print-matchup-copy">
            <div className="print-opponent">{opponent}</div>
            {secondary && <div className="print-legends">{secondary}</div>}
          </div>
        </div>

        <div
          className="print-type-pill"
          style={{
            color: "#222",
            border: `1px solid ${tone}88`,
            background: `${tone}22`,
          }}
        >
          {matchup.type || "Even Matchup"}
        </div>
      </div>

      <div className="print-swap-grid">
        <PrintCardGroup title="Take OUT" cards={matchup.out} isOut />
        <PrintCardGroup title="Bring IN" cards={matchup.in} />
      </div>

      {showGoingSecond && (
        <div className="print-second-plan">
          <div className="print-second-label">Going second</div>
          <div className="print-swap-grid">
            <PrintCardGroup title="Take OUT" cards={goingSecond.out} isOut />
            <PrintCardGroup title="Bring IN" cards={goingSecond.in} />
          </div>
        </div>
      )}

      {matchup.notes && (
        <div className="print-notes-block">
          <span className="print-notes-label">Notes</span>
          <div className="print-notes">{matchup.notes}</div>
        </div>
      )}
    </article>
  );
}

function PrintSideboardGuide({ deckName, author, matchups, parsed }) {
  const legendName = parsed?.legend?.[0]?.name || "";
  const championName = parsed?.champion?.[0]?.name || "";
  const currentDeckLegend = legendName ? lookupCard(legendName, "Legend") : null;

  return (
    <section className="print-sheet">
      <header className="print-header">
        <div className="print-hero">
          <div className="print-kicker">Riftbound Sideboard Guide</div>
          <h1>{deckName || "Sideboard Guide"}</h1>

          <div className="print-meta">
            {legendName && <span><strong>Legend:</strong> {legendName}</span>}
            {championName && <span><strong>Champion:</strong> {championName}</span>}
            {author && <span><strong>By:</strong> {author}</span>}
            <span><strong>Matchups:</strong> {matchups?.length || 0}</span>
          </div>
        </div>
      </header>

      {matchups?.length ? (
        <div className="print-matchup-list">
          {matchups.map((m, i) => (
            <PrintMatchupCard key={i} matchup={m} idx={i} currentDeckLegend={currentDeckLegend} />
          ))}
        </div>
      ) : (
        <div className="print-no-matchups">No sideboard matchups added.</div>
      )}

      <footer className="print-footer">
        <span>Prepared sideboard plan</span>
        <span>{deckName || "Deck"}</span>
      </footer>
    </section>
  );
}

function GuidePreview({ deckName, author, matchups, parsed, theme }) {
  const { legend, champion, battlefields, runes } = parsed;
  const T = theme || {};
  const legCard = legend[0];
  const cmpCard = champion[0];
  const bgCard = legCard ? lookupCard(legCard.name, "Legend") : null;

  return (
    <div
      style={{
        width: 1180,
        minHeight: 700,
        position: "relative",
        overflow: "hidden",
        fontFamily: FONT_FAMILY.display,
        border: `1px solid ${COLOR.borderStrong}`,
        borderRadius: RADIUS.xl,
        boxShadow: `0 24px 64px rgba(0,0,0,0.5)`,
      }}
    >
      {bgCard?.imageUrl && (
        <img
          src={proxiedImageUrl(bgCard.imageUrl)}
          alt=""
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            objectFit: "cover",
            objectPosition: "top center",
            opacity: 0.18,
            filter: "blur(3px) saturate(1.55)",
            transform: "scale(1.06)",
          }}
        />
      )}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background: `linear-gradient(155deg,${T.bg || "rgba(7,0,0,0.91)"} 0%,rgba(8,4,4,0.86) 50%,rgba(4,4,4,0.93) 100%)`,
        }}
      />
      <div
        style={{
          position: "absolute",
          top: -90,
          left: -90,
          width: 400,
          height: 400,
          borderRadius: "50%",
          background: `radial-gradient(circle,${T.glow || "rgba(160,25,0,0.11)"},transparent 70%)`,
          pointerEvents: "none",
        }}
      />
      <div
        style={{
          position: "absolute",
          bottom: -60,
          right: -60,
          width: 280,
          height: 280,
          borderRadius: "50%",
          background: `radial-gradient(circle,${T.glow || "rgba(160,25,0,0.07)"},transparent 70%)`,
          pointerEvents: "none",
        }}
      />

      <div style={{ position: "relative", zIndex: 1 }}>
        <div style={{ textAlign: "center", padding: `${SPACE.xxl}px 32px ${SPACE.lg}px` }}>
          {runes.length > 0 && (
            <div style={{ display: "flex", justifyContent: "center", gap: SPACE.xs, marginBottom: SPACE.md }}>
              {runes.map((r) => {
                const dom = r.name.replace(/\s*rune\s*/i, "").trim();
                return Array(Math.min(r.count, 12))
                  .fill(0)
                  .map((_, i) => (
                    <RuneIcon key={`${r.name}-${i}`} domain={dom} size={14} />
                  ));
              })}
            </div>
          )}
          <h1
            style={{
              margin: `0 0 ${SPACE.xxs}px`,
              fontSize: FONT.display + 4,
              fontWeight: 900,
              fontFamily: FONT_FAMILY.brand,
              color: COLOR.text,
              letterSpacing: 0.5,
              lineHeight: 1.1,
            }}
          >
            {deckName || "Deck Name"}
          </h1>
          <h2 style={{ margin: `${SPACE.xs}px 0 0`, fontSize: FONT.sm, fontWeight: 600, color: T.accent || COLOR.gold, letterSpacing: 2, textTransform: "uppercase" }}>
            Sideboard quick guide
          </h2>
        </div>

        <div
          style={{
            height: 1,
            background: COLOR.borderSubtle,
            margin: `${SPACE.md}px 28px ${SPACE.lg}px`,
          }}
        />

        <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) 330px" }}>
          <div style={{ borderRight: `1px solid ${COLOR.borderFaint}` }}>
            <div style={{ padding: `${SPACE.md}px ${SPACE.xl}px ${SPACE.md}px`, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <span style={{ fontSize: FONT.lg, fontWeight: 700, color: COLOR.text, letterSpacing: 0.5 }}>Sideboarding</span>
              <span style={{ fontSize: FONT.xs, color: COLOR.textSubtle, fontWeight: 500 }}>{matchups.length} matchup{matchups.length === 1 ? "" : "s"}</span>
            </div>
            <MatchupTableHeader theme={T} variant="preview" />

            {matchups.length === 0 ? (
              <div style={{ padding: SPACE.xl, color: COLOR.textFaint, fontSize: FONT.sm, fontStyle: "italic" }}>No matchups added.</div>
            ) : (
              matchups.map((m, i) => (
                <MatchupRow key={i} m={m} idx={i} currentDeckLegend={bgCard} theme={T} variant="preview" />
              ))
            )}
          </div>

          <div style={{ padding: `${SPACE.lg}px ${SPACE.xl}px`, display: "flex", flexDirection: "column", gap: SPACE.xl, background: "rgba(0,0,0,0.12)" }}>
            {(legCard || cmpCard) && (
              <div style={{ display: "flex", gap: SPACE.lg, justifyContent: "center" }}>
                {legCard && (
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: SPACE.xs }}>
                    <div style={{ fontSize: FONT.xxs, color: T.accent || COLOR.gold, letterSpacing: 0.5, textTransform: "uppercase", fontWeight: 700 }}>
                      Legend
                    </div>
                    <CardImage framed name={legCard.name} wantedType="Legend" w={126} h={176} />
                    <div style={{ fontSize: FONT.sm, color: COLOR.text, fontWeight: 700, textAlign: "center", maxWidth: 126 }}>
                      {legCard.name.split(",")[0]}
                    </div>
                  </div>
                )}

                {cmpCard && (
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: SPACE.xs }}>
                    <div style={{ fontSize: FONT.xxs, color: COLOR.champion, letterSpacing: 0.5, textTransform: "uppercase", fontWeight: 700 }}>
                      Champion
                    </div>
                    <CardImage framed name={cmpCard.name} wantedType="Champion" w={126} h={176} />
                    <div style={{ fontSize: FONT.sm, color: COLOR.text, fontWeight: 700, textAlign: "center", maxWidth: 126 }}>
                      {cmpCard.name.split(",")[0]}
                    </div>
                  </div>
                )}
              </div>
            )}

            {battlefields.length > 0 && (
              <div>
                <div style={{ fontSize: FONT.md, fontWeight: 700, color: T.accent || COLOR.text, letterSpacing: 0.5, marginBottom: SPACE.sm }}>
                  Battlefields
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: SPACE.sm, alignItems: "center" }}>
                  {battlefields.map((b, i) => (
                    <BfCard key={i} name={b.name} note={b.note} />
                  ))}
                </div>
              </div>
            )}

            {runes.length > 0 && (
              <div>
                <div style={{ fontSize: FONT.md, fontWeight: 700, color: T.accent || COLOR.text, letterSpacing: 0.5, marginBottom: SPACE.sm }}>
                  Runes
                </div>
                {runes.map((r, i) => (
                  <RuneRow key={i} name={r.name} count={r.count} />
                ))}
              </div>
            )}
          </div>
        </div>

        <div
          style={{
            borderTop: `1px solid ${T.border || "rgba(255,80,30,0.1)"}`,
            padding: `${SPACE.md}px 28px`,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            background: T.glow,
          }}
        >
          {author && <div style={{ fontSize: FONT.sm, color: T.accent || COLOR.textSubtle, opacity: 0.82 }}>Prepared by {author}</div>}
          <div style={{ fontSize: FONT.xs, color: COLOR.textFaint, letterSpacing: 0.5 }}>RIFTBOUND MATCHUP GUIDE</div>
        </div>
      </div>
    </div>
  );
}

// ── DECK PREVIEW ───────────────────────────────────────────────────────────
function DeckPreviewSection({ title, meta, color, theme, children }) {
  const T = theme || {};

  return (
    <section
      style={{
        background: COLOR.panel,
        border: `1px solid ${COLOR.borderSubtle}`,
        borderRadius: RADIUS.lg,
        padding: SPACE.xl,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: SPACE.lg,
          marginBottom: SPACE.lg,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: SPACE.md }}>
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: "50%",
              background: color,
              flexShrink: 0,
            }}
          />
          <span style={{ fontSize: FONT.base, fontWeight: 600, color: COLOR.text }}>
            {title}
          </span>
        </div>
        {meta && (
          <span
            style={{
              padding: `${SPACE.xxs}px ${SPACE.md}px`,
              borderRadius: RADIUS.pill,
              background: COLOR.surface,
              border: `1px solid ${COLOR.borderSubtle}`,
              color: COLOR.textMuted,
              fontSize: FONT.xs,
              fontWeight: 500,
            }}
          >
            {meta}
          </span>
        )}
      </div>
      {children}
    </section>
  );
}

function DeckPreviewCardTile({ card, theme, sideboard = false }) {
  const T = theme || {};
  const accent = sideboard ? COLOR.in : T.accent || COLOR.gold;

  return (
    <div style={{ width: 76, display: "flex", flexDirection: "column", alignItems: "center", gap: SPACE.xs }}>
      <div style={{ position: "relative" }}>
        <CardImage
          name={card.name}
          w={72}
          h={101}
          radius={7}
          border={`1px solid ${sideboard ? "rgba(110,255,168,0.32)" : T.borderBright || "rgba(255,160,80,0.3)"}`}
        />
        <span
          style={{
            position: "absolute",
            top: 5,
            right: 5,
            minWidth: 22,
            height: 22,
            padding: `0 ${SPACE.xs}px`,
            borderRadius: RADIUS.lg,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "rgba(5,3,3,0.9)",
            border: `1px solid ${accent}88`,
            color: accent,
            fontSize: FONT.sm,
            fontWeight: 700,
            boxShadow: "0 2px 8px rgba(0,0,0,0.65)",
          }}
        >
          ×{card.count}
        </span>
      </div>
      <div
        title={card.name}
        style={{
          width: "100%",
          minHeight: 24,
          color: COLOR.textSoft,
          fontSize: FONT.xxs,
          fontFamily: FONT_FAMILY.display,
          fontWeight: 700,
          textAlign: "center",
          lineHeight: 1.35,
          overflow: "hidden",
          display: "-webkit-box",
          WebkitLineClamp: 2,
          WebkitBoxOrient: "vertical",
        }}
      >
        {card.name}
      </div>
    </div>
  );
}

function DeckPreviewFeatureCard({ entry, type, theme }) {
  if (!entry) return null;

  const T = theme || {};
  const isLegend = type === "Legend";
  const resolved = lookupCard(entry.name, isLegend ? "Legend" : "Champion");
  const character = isLegend && resolved ? getLegendTitle(resolved) : entry.name.split(",")[0].trim();
  const subtitle = isLegend && resolved
    ? getLegendSubtitle(resolved)
    : entry.name.includes(",")
      ? entry.name.split(",").slice(1).join(",").trim()
      : "";
  const accent = isLegend ? T.accent || COLOR.gold : COLOR.champion;

  return (
    <div
      style={{
        minHeight: 212,
        display: "grid",
        gridTemplateColumns: "126px 1fr",
        alignItems: "center",
        gap: SPACE.xl,
        padding: SPACE.lg,
        borderRadius: RADIUS.lg,
        background: isLegend ? `linear-gradient(135deg,${T.glow || "rgba(255,120,60,0.1)"},transparent 60%), ${COLOR.panel}` : COLOR.panel,
        border: `1px solid ${COLOR.borderSubtle}`,
      }}
    >
      <CardImage framed name={entry.name} wantedType={type} w={126} h={176} />
      <div style={{ minWidth: 0 }}>
        <div style={{ color: accent, fontSize: FONT.xs, fontWeight: 600, letterSpacing: 0.5, textTransform: "uppercase", marginBottom: SPACE.sm }}>
          {type}
        </div>
        <div style={{ color: COLOR.text, fontSize: FONT.xl + 4, fontWeight: 700, lineHeight: 1.15, letterSpacing: -0.3 }}>
          {character || entry.name}
        </div>
        {subtitle && (
          <div style={{ color: COLOR.textMuted, fontSize: FONT.sm, lineHeight: 1.4, marginTop: SPACE.sm, fontFamily: FONT_FAMILY.body }}>
            {subtitle}
          </div>
        )}
        <div
          style={{
            width: 44,
            height: 2,
            marginTop: SPACE.lg,
            borderRadius: RADIUS.sm,
            background: `linear-gradient(90deg,${accent},transparent)`,
          }}
        />
      </div>
    </div>
  );
}

function DeckPreview({ parsed, theme }) {
  const { legend, champion, mainDeck, battlefields, runes, sideboard } = parsed;
  const T = theme || {};
  const mainCount = mainDeck.reduce((sum, card) => sum + card.count, 0);
  const sideCount = sideboard.reduce((sum, card) => sum + card.count, 0);
  const runeCount = runes.reduce((sum, rune) => sum + rune.count, 0);
  const statItems = [
    [mainCount, "Main"],
    [sideCount, "Side"],
    [battlefields.reduce((sum, card) => sum + card.count, 0), "Fields"],
    [runeCount, "Runes"],
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: SPACE.xl }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: SPACE.xl,
          flexWrap: "wrap",
          padding: `${SPACE.xs}px ${SPACE.xs}px`,
        }}
      >
        <div>
          <div style={{ color: COLOR.text, fontSize: FONT.xl, fontWeight: 700, letterSpacing: -0.2 }}>Deck overview</div>
          <div style={{ color: COLOR.textSubtle, fontSize: FONT.sm, marginTop: SPACE.xs, fontFamily: FONT_FAMILY.body }}>
            Visual card breakdown and sideboard composition
          </div>
        </div>
        <div style={{ display: "flex", gap: SPACE.sm, flexWrap: "wrap", justifyContent: "flex-end" }}>
          {statItems.map(([value, label]) => (
            <div
              key={label}
              style={{
                minWidth: 76,
                padding: `${SPACE.md}px ${SPACE.lg}px`,
                borderRadius: RADIUS.md,
                background: COLOR.panel,
                border: `1px solid ${COLOR.borderSubtle}`,
              }}
            >
              <div style={{ color: COLOR.textSubtle, fontSize: FONT.xs, fontWeight: 500 }}>{label}</div>
              <div style={{ color: COLOR.text, fontSize: FONT.xl, fontWeight: 700, fontVariantNumeric: "tabular-nums", marginTop: 2 }}>{value}</div>
            </div>
          ))}
        </div>
      </div>

      {(legend.length > 0 || champion.length > 0) && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(300px,1fr))", gap: SPACE.lg }}>
          {legend.map((entry, index) => (
            <DeckPreviewFeatureCard key={`legend-${index}`} entry={entry} type="Legend" theme={T} />
          ))}
          {champion.map((entry, index) => (
            <DeckPreviewFeatureCard key={`champion-${index}`} entry={entry} type="Champion" theme={T} />
          ))}
        </div>
      )}

      {mainDeck.length > 0 && (
        <DeckPreviewSection title="Main Deck" meta={`${mainCount} cards · ${mainDeck.length} unique`} color={T.accent || COLOR.gold} theme={T}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "14px 10px", alignItems: "flex-start" }}>
            {mainDeck.map((card, index) => (
              <DeckPreviewCardTile key={`${card.name}-${index}`} card={card} theme={T} />
            ))}
          </div>
        </DeckPreviewSection>
      )}

      {sideboard.length > 0 && (
        <DeckPreviewSection title="Sideboard" meta={`${sideCount} cards · ${sideboard.length} unique`} color={COLOR.in} theme={T}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "14px 10px", alignItems: "flex-start" }}>
            {sideboard.map((card, index) => (
              <DeckPreviewCardTile key={`${card.name}-${index}`} card={card} theme={T} sideboard />
            ))}
          </div>
        </DeckPreviewSection>
      )}

      {(battlefields.length > 0 || runes.length > 0) && (
        <div style={{ display: "grid", gridTemplateColumns: battlefields.length && runes.length ? "minmax(0,1.45fr) minmax(240px,0.55fr)" : "1fr", gap: SPACE.lg }}>
          {battlefields.length > 0 && (
            <DeckPreviewSection title="Battlefields" meta={`${battlefields.reduce((sum, card) => sum + card.count, 0)} cards`} color={COLOR.battlefield} theme={T}>
              <div style={{ display: "flex", flexWrap: "wrap", gap: SPACE.md }}>
                {battlefields.map((card, index) => (
                  <BfCard key={`${card.name}-${index}`} name={card.name} note={card.note} />
                ))}
              </div>
            </DeckPreviewSection>
          )}

          {runes.length > 0 && (
            <DeckPreviewSection title="Runes" meta={`${runeCount} total`} color={T.accent || COLOR.gold} theme={T}>
              <div style={{ display: "flex", flexDirection: "column", gap: SPACE.md }}>
                {runes.map((rune, index) => (
                  <RuneRow key={`${rune.name}-${index}`} name={rune.name} count={rune.count} />
                ))}
              </div>
            </DeckPreviewSection>
          )}
        </div>
      )}

    </div>
  );
}

// ── CARD LIBRARY ───────────────────────────────────────────────────────────
const DECK_SECTION_HEADERS = {
  legend: "Legend",
  champion: "Champion",
  mainDeck: "MainDeck",
  battlefields: "Battlefields",
  runes: "Runes",
  sideboard: "Sideboard",
};
const DECK_SECTION_ORDER = Object.keys(DECK_SECTION_HEADERS);
const DECK_LIMITS = { mainDeck: 40, sideboard: 10, runes: 12, battlefields: 3 };
const MAX_COPIES = 3;
const LIBRARY_DOMAINS = ["Fury", "Calm", "Mind", "Body", "Chaos", "Order", "Colorless"];
const LIBRARY_RARITIES = ["Common", "Uncommon", "Rare", "Epic", "Showcase"];
const LIBRARY_PAGE = 60;
const LIB_BTN = {
  background: "rgba(255,255,255,0.05)",
  border: "1px solid rgba(255,255,255,0.1)",
  borderRadius: RADIUS.sm,
  height: 22,
  color: COLOR.textSoft,
  fontSize: FONT.lg,
  fontWeight: 700,
  lineHeight: 1,
  padding: 0,
  cursor: "pointer",
};

function deckSectionOfLine(line) {
  const hdr = line.match(/^([A-Za-z\s]+):?\s*$/);
  return hdr ? DECK_SECTION_MAP[hdr[1].trim().toLowerCase()] || null : null;
}

// Change the count of one card inside one section of the decklist text,
// keeping the rest of the text (order, other sections) untouched.
function adjustDeckText(text, section, name, delta, { max = Infinity, replace = false } = {}) {
  const lines = text.split("\n");
  const headerIdx = {};
  const lastIdx = {};
  const sectionCardIdx = [];
  let current = null;
  let found = -1;

  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const sec = deckSectionOfLine(line);
    if (sec) {
      current = sec;
      if (headerIdx[sec] === undefined) headerIdx[sec] = i;
      lastIdx[sec] = i;
      return;
    }
    if (!current) return;
    const m = line.match(/^(\d+)\s+(.+)$/);
    if (!m) return;
    lastIdx[current] = i;
    if (current !== section) return;
    sectionCardIdx.push(i);
    if (found < 0 && normalizeName(m[2]) === normalizeName(name)) found = i;
  });

  // Single-slot sections (Legend, Champion): swap the card in.
  if (replace && delta > 0) {
    if (found >= 0 && sectionCardIdx.length === 1) return text;
    for (const i of [...sectionCardIdx].reverse()) lines.splice(i, 1);
    const removedBefore = (idx) => sectionCardIdx.filter((i) => i < idx).length;
    if (headerIdx[section] !== undefined) {
      const at = headerIdx[section] - removedBefore(headerIdx[section]) + 1;
      lines.splice(at, 0, `1 ${name}`);
      return lines.join("\n");
    }
    return insertNewSection(lines.join("\n"), section, `1 ${name}`);
  }

  if (found >= 0) {
    const m = lines[found].trim().match(/^(\d+)\s+(.+)$/);
    const next = Math.min(max, parseInt(m[1], 10) + delta);
    if (next <= 0) lines.splice(found, 1);
    else lines[found] = `${next} ${m[2].trim()}`;
    return lines.join("\n");
  }

  if (delta <= 0) return text;
  const entry = `${Math.min(delta, max)} ${name}`;
  if (headerIdx[section] !== undefined) {
    lines.splice(lastIdx[section] + 1, 0, entry);
    return lines.join("\n");
  }
  return insertNewSection(text, section, entry);
}

function insertNewSection(text, section, entry) {
  const lines = text.split("\n");
  const later = DECK_SECTION_ORDER.slice(DECK_SECTION_ORDER.indexOf(section) + 1);
  let at = -1;
  lines.forEach((raw, i) => {
    if (at < 0 && later.includes(deckSectionOfLine(raw.trim()))) at = i;
  });
  if (at < 0) {
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    at = lines.length;
  }
  lines.splice(at, 0, `${DECK_SECTION_HEADERS[section]}:`, entry);
  return lines.join("\n");
}

const EMPTY_DECK_TEXT = DECK_SECTION_ORDER.map((s) => `${DECK_SECTION_HEADERS[s]}:`).join("\n");

// Legends are written to the decklist as "Character, Title" so they match
// how the rest of the app resolves them.
function deckNameOf(card) {
  return card.type === "Legend" ? getLegendFullName(card) || card.name : card.name;
}

function isChampionCandidate(card) {
  return card.type === "Unit" && card.name.includes(",");
}

function deckSectionForCard(card, target) {
  if (card.type === "Legend") return "legend";
  if (card.type === "Battlefield") return "battlefields";
  if (card.type === "Rune") return "runes";
  return target;
}

function sumCounts(entries) {
  return entries.reduce((total, c) => total + c.count, 0);
}

function LibraryChip({ active, color, onClick, children, title }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      title={title}
      style={{
        ...BS,
        padding: `${SPACE.xs}px ${SPACE.md}px`,
        fontSize: FONT.xs,
        color: active ? COLOR.text : color || COLOR.textMuted,
        background: active ? `${color || COLOR.textSubtle}30` : "rgba(255,255,255,0.025)",
        border: `1px solid ${active ? color || COLOR.textMuted : COLOR.borderSubtle}`,
      }}
    >
      {children}
    </button>
  );
}

function LibraryCardTile({ card, count, section, canAdd, addTitle, onAdd, onRemove, onChampion, isChampion, theme }) {
  const [fail, setFail] = useState(false);
  const displayName = deckNameOf(card);
  const T = theme || {};
  const domainColor = DOMAIN_COLORS[card.domain?.[0]]?.border || COLOR.textSubtle;
  const landscape = card.orientation === "landscape" || card.type === "Battlefield";
  const details = [
    displayName,
    [card.type, card.domain?.join(" / "), card.energy !== null ? `${card.energy} energy` : null, card.might !== null ? `${card.might} might` : null]
      .filter(Boolean)
      .join(" · "),
    `${card.setLabel} ${card.publicCode} · ${card.rarity}`,
    card.text,
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: SPACE.xs, minWidth: 0 }}>
      <button
        onClick={canAdd ? onAdd : undefined}
        title={canAdd ? `${details}\n\nClick: ${addTitle}` : `${details}\n\n${addTitle}`}
        aria-label={`Add ${displayName}`}
        style={{
          position: "relative",
          padding: 0,
          width: "100%",
          aspectRatio: "744 / 1039",
          borderRadius: RADIUS.md,
          overflow: "hidden",
          cursor: canAdd ? "pointer" : "not-allowed",
          background: COLOR.cardBg,
          border: `1px solid ${count > 0 ? T.accent || domainColor : COLOR.borderSubtle}`,
          boxShadow: count > 0 ? `0 0 0 1px ${T.accent || domainColor}55, 0 6px 16px rgba(0,0,0,0.5)` : "0 4px 12px rgba(0,0,0,0.4)",
          opacity: canAdd || count > 0 ? 1 : 0.55,
        }}
      >
        {card.imageUrl && !fail ? (
          <img
            src={proxiedImageUrl(card.imageUrl)}
            alt={displayName}
            loading="lazy"
            onError={() => setFail(true)}
            style={{
              width: "100%",
              height: "100%",
              objectFit: landscape ? "contain" : "cover",
              display: "block",
            }}
          />
        ) : (
          <div style={{ padding: SPACE.md, color: domainColor, fontSize: FONT.sm, fontFamily: FONT_FAMILY.display, fontWeight: 700 }}>{displayName}</div>
        )}
        {count > 0 && (
          <span
            style={{
              position: "absolute",
              top: 6,
              right: 6,
              minWidth: 24,
              height: 24,
              padding: `0 ${SPACE.sm}px`,
              borderRadius: RADIUS.lg,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              background: "rgba(5,3,3,0.92)",
              border: `1px solid ${T.accent || COLOR.gold}`,
              color: T.accent || COLOR.gold,
              fontSize: FONT.md,
              fontWeight: 700,
            }}
          >
            ×{count}
          </span>
        )}
        {isChampion && (
          <span
            style={{
              position: "absolute",
              left: 6,
              top: 6,
              padding: `${SPACE.xxs}px ${SPACE.sm}px`,
              borderRadius: RADIUS.md,
              background: "rgba(5,3,3,0.92)",
              color: COLOR.champion,
              fontSize: FONT.xxs,
              fontWeight: 700,
              fontFamily: FONT_FAMILY.display,
              letterSpacing: 0.5,
            }}
          >
            CHAMPION
          </span>
        )}
      </button>
      <div
        title={displayName}
        style={{
          color: COLOR.textSoft,
          fontSize: FONT.xs,
          fontFamily: FONT_FAMILY.display,
          fontWeight: 700,
          lineHeight: 1.3,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
      >
        {displayName}
      </div>
      <div style={{ display: "flex", gap: SPACE.xs }}>
        <button
          onClick={onRemove}
          disabled={count === 0}
          aria-label={`Remove ${displayName}`}
          style={{ ...LIB_BTN, flex: 1, opacity: count === 0 ? 0.35 : 1, cursor: count === 0 ? "default" : "pointer" }}
        >
          −
        </button>
        <button
          onClick={onAdd}
          disabled={!canAdd}
          aria-label={`Add ${displayName}`}
          style={{ ...LIB_BTN, flex: 1, opacity: canAdd ? 1 : 0.35, cursor: canAdd ? "pointer" : "default" }}
        >
          +
        </button>
        {onChampion && (
          <button
            onClick={onChampion}
            title={isChampion ? "Current Champion" : "Set as Champion"}
            aria-label={`Set ${displayName} as Champion`}
            style={{ ...LIB_BTN, padding: `0 ${SPACE.sm}px`, color: isChampion ? COLOR.text : COLOR.champion, background: isChampion ? "rgba(176,176,212,0.25)" : LIB_BTN.background }}
          >
            ★
          </button>
        )}
      </div>
    </div>
  );
}

// First step of building a deck: pick the Legend, which decides the
// domains the rest of the deck can use.
function LegendPicker({ current, onPick, onCancel, theme }) {
  const T = theme || {};
  const [query, setQuery] = useState("");
  const [domain, setDomain] = useState(null);

  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    return legendsArr.filter((legend) => {
      if (domain && !legend.domain.includes(domain)) return false;
      if (!q) return true;
      return `${getLegendFullName(legend)} ${legend.domain.join(" ")}`.toLowerCase().includes(q);
    });
  }, [query, domain]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: SPACE.lg }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: SPACE.lg, flexWrap: "wrap" }}>
        <div>
          <div style={{ fontSize: FONT.xs, fontWeight: 600, color: T.accent || COLOR.gold, textTransform: "uppercase", letterSpacing: 0.5 }}>Step 1 of 2</div>
          <h2 style={{ margin: `${SPACE.xs}px 0 0`, fontSize: FONT.xl + 4, fontWeight: 700, letterSpacing: -0.3, color: COLOR.text }}>Choose your Legend</h2>
          <div style={{ marginTop: SPACE.xs, fontSize: FONT.sm, color: COLOR.textSubtle }}>
            Your Legend decides your two domains. The card library then only shows cards you can play.
          </div>
        </div>
        {onCancel && (
          <button onClick={onCancel} style={{ ...BS, background: COLOR.surface, border: `1px solid ${COLOR.borderStrong}` }}>
            Keep current Legend
          </button>
        )}
      </div>

      <div style={{ display: "flex", gap: SPACE.md, flexWrap: "wrap", alignItems: "center" }}>
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search Legends…"
          aria-label="Search Legends"
          autoFocus
          style={{ ...IS, flex: "1 1 220px" }}
        />
        <div style={{ display: "flex", gap: SPACE.xs, flexWrap: "wrap" }}>
          {LIBRARY_DOMAINS.filter((d) => d !== "Colorless").map((d) => (
            <button
              key={d}
              onClick={() => setDomain(domain === d ? null : d)}
              aria-pressed={domain === d}
              title={d}
              style={{
                ...BS,
                display: "flex",
                alignItems: "center",
                gap: 6,
                padding: `${SPACE.xs}px ${SPACE.md}px ${SPACE.xs}px ${SPACE.xs}px`,
                borderRadius: RADIUS.pill,
                fontSize: FONT.sm,
                background: domain === d ? COLOR.surfaceHover : "transparent",
                border: `1px solid ${domain === d ? COLOR.borderStrong : COLOR.borderSubtle}`,
                color: domain === d ? COLOR.text : COLOR.textMuted,
              }}
            >
              <RuneIcon domain={d} size={18} />
              {d}
            </button>
          ))}
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))", gap: SPACE.lg }}>
        {list.map((legend) => {
          const isCurrent = current && String(current.id) === String(legend.id);
          return (
            <button
              key={legend.id}
              onClick={() => onPick(legend)}
              title={`${getLegendFullName(legend)} · ${legend.domain.join(" / ")}`}
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: SPACE.sm,
                padding: SPACE.md,
                borderRadius: RADIUS.lg,
                cursor: "pointer",
                textAlign: "center",
                fontFamily: FONT_FAMILY.display,
                background: isCurrent ? T.glow || COLOR.surfaceHover : COLOR.surface,
                border: `1px solid ${isCurrent ? T.borderBright || COLOR.borderStrong : COLOR.borderFaint}`,
              }}
            >
              <CardImage imageUrl={legend.imageUrl} label={getLegendTitle(legend)} w={126} h={176} radius={RADIUS.md} />
              <div style={{ fontSize: FONT.md, fontWeight: 600, color: COLOR.text, lineHeight: 1.2 }}>{getLegendTitle(legend)}</div>
              <div style={{ fontSize: FONT.xs, color: COLOR.textSubtle, lineHeight: 1.2, minHeight: 14 }}>{getLegendSubtitle(legend)}</div>
              <div style={{ display: "flex", gap: SPACE.xs }}>
                {legend.domain.map((d) => (
                  <RuneIcon key={d} domain={d} size={18} title={d} />
                ))}
              </div>
            </button>
          );
        })}
      </div>
      {list.length === 0 && <div style={{ padding: 30, textAlign: "center", color: COLOR.textSubtle }}>No Legends match.</div>}
    </div>
  );
}

function championCandidates(legendCard) {
  const character = legendCard ? normalizeName(getLegendTitle(legendCard)) : "";
  if (!character) return [];
  return allCardsArr
    .filter((c) => isChampionCandidate(c) && normalizeName(c.name).startsWith(`${character},`))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Second step: the Chosen Champion, a unit of the Legend's character.
function ChampionPicker({ legendCard, current, onPick, onSkip, theme }) {
  const T = theme || {};
  const options = useMemo(() => championCandidates(legendCard), [legendCard?.id]);
  const currentKey = current ? normalizeName(current) : "";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: SPACE.lg }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: SPACE.lg, flexWrap: "wrap" }}>
        <div style={{ display: "flex", gap: SPACE.lg, alignItems: "center" }}>
          {legendCard && <CardImage imageUrl={legendCard.imageUrl} label={getLegendTitle(legendCard)} w={54} h={76} radius={RADIUS.sm} />}
          <div>
            <div style={{ fontSize: FONT.xs, fontWeight: 600, color: T.accent || COLOR.gold, textTransform: "uppercase", letterSpacing: 0.5 }}>Step 2 of 2</div>
            <h2 style={{ margin: `${SPACE.xs}px 0 0`, fontSize: FONT.xl + 4, fontWeight: 700, letterSpacing: -0.3, color: COLOR.text }}>Choose your Champion</h2>
            <div style={{ marginTop: SPACE.xs, fontSize: FONT.sm, color: COLOR.textSubtle }}>
              Your Chosen Champion must be a {legendCard ? getLegendTitle(legendCard) : "Legend"} unit. One copy is added to your main deck.
            </div>
          </div>
        </div>
        <button onClick={onSkip} style={{ ...BS, background: COLOR.surface, border: `1px solid ${COLOR.borderStrong}` }}>
          {current ? "Keep current" : "Skip for now"}
        </button>
      </div>

      {options.length ? (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(170px, 1fr))", gap: SPACE.lg }}>
          {options.map((card) => {
            const isCurrent = normalizeName(card.name) === currentKey;
            return (
              <button
                key={card.id}
                onClick={() => onPick(card)}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: SPACE.sm,
                  padding: SPACE.md,
                  borderRadius: RADIUS.lg,
                  cursor: "pointer",
                  fontFamily: FONT_FAMILY.display,
                  background: isCurrent ? T.glow || COLOR.surfaceHover : COLOR.surface,
                  border: `1px solid ${isCurrent ? T.borderBright || COLOR.borderStrong : COLOR.borderFaint}`,
                }}
              >
                <CardImage imageUrl={card.imageUrl} label={card.name} w={150} h={210} radius={RADIUS.md} />
                <div style={{ fontSize: FONT.md, fontWeight: 600, color: COLOR.text }}>{card.name.split(",")[0]}</div>
                <div style={{ fontSize: FONT.xs, color: COLOR.textSubtle }}>{card.name.split(",").slice(1).join(",").trim()}</div>
              </button>
            );
          })}
        </div>
      ) : (
        <div style={{ padding: 30, textAlign: "center", color: COLOR.textSubtle, border: `1px dashed ${COLOR.borderSubtle}`, borderRadius: RADIUS.lg }}>
          No champion units found for this Legend yet. You can set one later from the card library.
        </div>
      )}
    </div>
  );
}

const LIBRARY_VIEWS = [
  ["main", "Main deck", ["Unit", "Spell", "Gear"]],
  ["side", "Sideboard", ["Unit", "Spell", "Gear"]],
  ["battlefields", "Battlefields", ["Battlefield"]],
  ["runes", "Runes", ["Rune"]],
];

function CardLibrary({ deckText, setDeckText, parsed, legend, ready, theme }) {
  const T = theme || {};
  const [query, setQuery] = useState("");
  const [types, setTypes] = useState([]);
  const [domains, setDomains] = useState([]);
  const [fitsLegend, setFitsLegend] = useState(true);
  const [view, setView] = useState("main");
  const [step, setStep] = useState(null); // null | "legend" | "champion"
  const [pendingLegend, setPendingLegend] = useState(null);
  const [energy, setEnergy] = useState("Any");
  const [rarity, setRarity] = useState("Any");
  const [set, setSet] = useState("Any");
  const [sort, setSort] = useState("set");
  const [onlyInDeck, setOnlyInDeck] = useState(false);
  const [limit, setLimit] = useState(LIBRARY_PAGE);

  const sets = useMemo(() => {
    const map = new Map();
    for (const c of allCardsArr) if (c.setId) map.set(c.setId, c.setLabel || c.setId);
    return [...map.entries()];
  }, [ready]);

  const legendDomains = legend?.domain?.length ? [...legend.domain, "Colorless"] : null;
  const viewTypes = LIBRARY_VIEWS.find(([key]) => key === view)[2];
  const isCardView = view === "main" || view === "side";
  // Main deck and sideboard browse the same cards; the tab decides where a click adds them.
  const target = view === "side" ? "sideboard" : "mainDeck";

  // A new Legend (picked or imported) always starts filtered to its domains.
  useEffect(() => {
    setFitsLegend(true);
    setDomains([]);
  }, [legend?.id]);

  const counts = useMemo(() => {
    const result = {};
    for (const section of DECK_SECTION_ORDER) {
      const map = new Map();
      for (const entry of parsed[section]) {
        const key = normalizeName(entry.name);
        map.set(key, (map.get(key) || 0) + entry.count);
      }
      result[section] = map;
    }
    return result;
  }, [parsed]);

  const totals = {
    mainDeck: sumCounts(parsed.mainDeck),
    sideboard: sumCounts(parsed.sideboard),
    runes: sumCounts(parsed.runes),
    battlefields: sumCounts(parsed.battlefields),
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = allCardsArr.filter((c) => {
      if (!viewTypes.includes(c.type)) return false;
      if (types.length && !types.includes(c.type)) return false;
      if (domains.length && !c.domain.some((d) => domains.includes(d))) return false;
      if (fitsLegend && legendDomains && c.type !== "Legend" && !c.domain.every((d) => legendDomains.includes(d))) return false;
      if (energy !== "Any") {
        const e = Number(c.energy);
        if (c.energy === null || c.energy === "") return false;
        if (energy === "8+" ? e < 8 : e !== Number(energy)) return false;
      }
      if (rarity !== "Any" && c.rarity !== rarity) return false;
      if (set !== "Any" && c.setId !== set) return false;
      if (onlyInDeck && !DECK_SECTION_ORDER.some((s) => counts[s].has(normalizeName(deckNameOf(c))))) return false;
      if (q) {
        const hay = `${deckNameOf(c)} ${c.publicCode} ${c.text} ${c.type} ${c.domain.join(" ")}`.toLowerCase();
        if (!q.split(/\s+/).every((word) => hay.includes(word))) return false;
      }
      return true;
    });

    const bySet = (a, b) =>
      a.setId === b.setId ? (a.collectorNumber ?? 0) - (b.collectorNumber ?? 0) : a.setId.localeCompare(b.setId);
    const energyOf = (c) => (c.energy === null || c.energy === "" ? 99 : Number(c.energy));
    const sorters = {
      set: bySet,
      energy: (a, b) => energyOf(a) - energyOf(b) || deckNameOf(a).localeCompare(deckNameOf(b)),
      name: (a, b) => deckNameOf(a).localeCompare(deckNameOf(b)),
    };
    return list.sort(sorters[sort]);
  }, [ready, view, query, types, domains, fitsLegend, legendDomains?.join(), energy, rarity, set, sort, onlyInDeck, counts]);

  useEffect(() => setLimit(LIBRARY_PAGE), [view, query, types, domains, fitsLegend, energy, rarity, set, sort, onlyInDeck]);

  const toggle = (list, setList, value) =>
    setList(list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);

  const resetFilters = () => {
    setQuery("");
    setTypes([]);
    setDomains([]);
    setFitsLegend(true);
    setEnergy("Any");
    setRarity("Any");
    setSet("Any");
    setOnlyInDeck(false);
  };

  const describeAdd = (card) => {
    const key = normalizeName(deckNameOf(card));
    const section = deckSectionForCard(card, target);
    if (section === "legend") {
      return counts.legend.has(key) ? [false, "Already your Legend"] : [true, legend ? "Replace Legend" : "Set as Legend"];
    }
    if (section === "battlefields") {
      if (counts.battlefields.has(key)) return [false, "Battlefields are limited to 1 copy"];
      if (totals.battlefields >= DECK_LIMITS.battlefields) return [false, "You already have 3 Battlefields"];
      return [true, "Add to Battlefields"];
    }
    if (section === "runes") {
      if (totals.runes >= DECK_LIMITS.runes) return [false, "Rune deck is full (12)"];
      return [true, "Add to Runes"];
    }
    if (section === "sideboard" && totals.sideboard >= DECK_LIMITS.sideboard) return [false, `Sideboard is full (${DECK_LIMITS.sideboard})`];
    const copies = (counts.mainDeck.get(key) || 0) + (counts.sideboard.get(key) || 0);
    if (copies >= MAX_COPIES) return [false, `Max ${MAX_COPIES} copies across MainDeck and Sideboard`];
    return [true, `Add to ${section === "sideboard" ? "Sideboard" : "MainDeck"}`];
  };

  const addCard = (card) => {
    const [ok] = describeAdd(card);
    if (!ok) return;
    const section = deckSectionForCard(card, target);
    setDeckText((text) => adjustDeckText(text, section, deckNameOf(card), 1, { replace: section === "legend" }));
  };

  const removeCard = (card) => {
    const key = normalizeName(deckNameOf(card));
    let section = deckSectionForCard(card, target);
    // Fall back to whichever section actually holds the card.
    if (!counts[section].has(key)) section = DECK_SECTION_ORDER.find((s) => counts[s].has(key));
    if (!section) return;
    setDeckText((text) => adjustDeckText(text, section, deckNameOf(card), -1));
  };

  const setChampion = (card) => {
    setDeckText((text) => adjustDeckText(text, "champion", card.name, 1, { replace: true }));
  };

  const pickLegend = (card) => {
    setDeckText((text) => adjustDeckText(text, "legend", deckNameOf(card), 1, { replace: true }));
    setView("main");
    setPendingLegend(card);
    setStep(championCandidates(card).length ? "champion" : null);
  };

  const pickChampion = (card) => {
    setDeckText((text) => {
      let next = adjustDeckText(text, "champion", card.name, 1, { replace: true });
      // The Chosen Champion is also one of the main-deck cards.
      if (!parseDecklist(next).mainDeck.some((c) => normalizeName(c.name) === normalizeName(card.name))) {
        next = adjustDeckText(next, "mainDeck", card.name, 1);
      }
      return next;
    });
    setStep(null);
  };

  const selectStyle = { ...IS, width: "auto", padding: `${SPACE.sm}px ${SPACE.md}px`, fontSize: FONT.sm, borderColor: T.border };
  const visible = filtered.slice(0, limit);

  if (!ready) {
    return <div style={{ padding: 30, textAlign: "center", color: COLOR.textSubtle, fontSize: FONT.md }}>Loading card library…</div>;
  }

  if (!parsed.legend.length || step === "legend") {
    return (
      <LegendPicker
        current={legend}
        onPick={pickLegend}
        onCancel={parsed.legend.length ? () => setStep(null) : null}
        theme={T}
      />
    );
  }

  if (step === "champion") {
    return (
      <ChampionPicker
        legendCard={pendingLegend || legend}
        current={parsed.champion[0]?.name}
        onPick={pickChampion}
        onSkip={() => setStep(null)}
        theme={T}
      />
    );
  }

  const domainChoices = fitsLegend && legendDomains ? legendDomains : LIBRARY_DOMAINS;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: SPACE.lg }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: SPACE.lg, flexWrap: "wrap" }}>
        <div>
          <h2 style={{ margin: 0, fontSize: FONT.xl, fontWeight: 700, letterSpacing: -0.2, color: COLOR.text }}>Card library</h2>
          <div style={{ marginTop: SPACE.xs, fontSize: FONT.sm, color: COLOR.textSubtle, fontFamily: FONT_FAMILY.body }}>
            Click a card to add it to your decklist · {filtered.length} of {allCardsArr.length} cards
          </div>
        </div>
        <div style={{ display: "flex", gap: SPACE.sm, flexWrap: "wrap", alignItems: "center" }}>
          <button
            onClick={() => setStep("legend")}
            title="Change Legend"
            style={{ ...BS, display: "flex", alignItems: "center", gap: SPACE.sm, padding: `${SPACE.xs}px ${SPACE.md}px`, fontSize: FONT.xs, fontWeight: 500, color: COLOR.textMuted, background: COLOR.surface, border: `1px solid ${COLOR.borderSubtle}` }}
          >
            {(legend?.domain || []).map((d) => (
              <RuneIcon key={d} domain={d} size={16} title={d} />
            ))}
            <strong style={{ color: COLOR.text }}>{legend ? getLegendTitle(legend) : parsed.legend[0]?.name}</strong>
            <span style={{ color: COLOR.textSubtle }}>· Change</span>
          </button>
          <button
            onClick={() => {
              setPendingLegend(null);
              setStep("champion");
            }}
            title="Change Chosen Champion"
            style={{ ...BS, display: "flex", alignItems: "center", gap: SPACE.sm, padding: `${SPACE.xs}px ${SPACE.md}px ${SPACE.xs}px ${SPACE.xs}px`, fontSize: FONT.xs, fontWeight: 500, color: COLOR.textMuted, background: COLOR.surface, border: `1px solid ${parsed.champion[0] ? COLOR.borderSubtle : T.borderBright || COLOR.borderStrong}` }}
          >
            {parsed.champion[0] ? (
              <>
                <CardImage name={parsed.champion[0].name} w={18} h={25} radius={3} border="none" />
                <span>Champion</span>
                <strong style={{ color: COLOR.text }}>{parsed.champion[0].name.split(",").slice(1).join(",").trim() || parsed.champion[0].name}</strong>
              </>
            ) : (
              <strong style={{ color: T.accent || COLOR.text, paddingLeft: SPACE.xs }}>+ Choose champion</strong>
            )}
          </button>
        </div>
      </div>

      <div role="tablist" aria-label="Card types" style={{ display: "flex", gap: SPACE.xs, borderBottom: `1px solid ${COLOR.borderSubtle}` }}>
        {LIBRARY_VIEWS.map(([key, label]) => {
          const active = view === key;
          const meta =
            key === "main"
              ? `${totals.mainDeck}/${DECK_LIMITS.mainDeck}`
              : key === "side"
                ? `${totals.sideboard}/${DECK_LIMITS.sideboard}`
                : key === "battlefields"
                ? `${totals.battlefields}/${DECK_LIMITS.battlefields}`
                : `${totals.runes}/${DECK_LIMITS.runes}`;
          return (
            <button
              key={key}
              role="tab"
              aria-selected={active}
              onClick={() => {
                setView(key);
                setTypes([]);
                setDomains([]);
                setEnergy("Any");
              }}
              style={{
                ...BS,
                display: "flex",
                alignItems: "center",
                gap: SPACE.sm,
                padding: `${SPACE.md}px ${SPACE.lg}px`,
                marginBottom: -1,
                borderRadius: 0,
                background: "transparent",
                borderBottom: `2px solid ${active ? T.accent || COLOR.gold : "transparent"}`,
                color: active ? COLOR.text : COLOR.textMuted,
              }}
            >
              {label}
              <span style={{ fontSize: FONT.xs, fontWeight: 500, color: COLOR.textSubtle, fontVariantNumeric: "tabular-nums" }}>{meta}</span>
            </button>
          );
        })}
      </div>

      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: SPACE.md,
          padding: SPACE.md,
          borderRadius: RADIUS.lg,
          background: "rgba(0,0,0,0.2)",
          border: `1px solid ${T.border}`,
        }}
      >
        <div style={{ display: "flex", gap: SPACE.md, flexWrap: "wrap", alignItems: "center" }}>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search name, card text or code (e.g. OGN-001)…"
            aria-label="Search cards"
            style={{ ...IS, flex: "1 1 240px", borderColor: T.border, padding: `${SPACE.md}px ${SPACE.lg}px` }}
          />
        </div>

        {isCardView && (
        <div style={{ display: "flex", gap: SPACE.xs, flexWrap: "wrap", alignItems: "center" }}>
          <span style={{ ...LS, marginBottom: 0, marginRight: 4 }}>Type</span>
          {viewTypes.map((t) => (
            <LibraryChip key={t} active={types.includes(t)} color={T.accent} onClick={() => toggle(types, setTypes, t)}>
              {t}
            </LibraryChip>
          ))}
        </div>
        )}

        {view !== "battlefields" && (
        <div style={{ display: "flex", gap: SPACE.xs, flexWrap: "wrap", alignItems: "center" }}>
          <span style={{ ...LS, marginBottom: 0, marginRight: 4 }}>Domain</span>
          {domainChoices.filter((d) => view !== "runes" || d !== "Colorless").map((d) => (
            <LibraryChip key={d} active={domains.includes(d)} color={DOMAIN_COLORS[d].text} onClick={() => toggle(domains, setDomains, d)}>
              {d}
            </LibraryChip>
          ))}
          <LibraryChip
            active={fitsLegend}
            color={COLOR.gold}
            onClick={() => setFitsLegend((v) => !v)}
            title={legendDomains ? `Only cards playable with ${getLegendFullName(legend)} (${legend.domain.join(" / ")})` : "Add a Legend to your deck first"}
          >
            {legendDomains ? `Only ${legend.domain.join(" + ")}` : "Fits my Legend"}
          </LibraryChip>
        </div>
        )}

        <div style={{ display: "flex", gap: SPACE.md, flexWrap: "wrap", alignItems: "center" }}>
          {isCardView && (
          <label style={{ ...LS, marginBottom: 0 }}>
            Energy{" "}
            <select value={energy} onChange={(e) => setEnergy(e.target.value)} style={selectStyle}>
              {["Any", "0", "1", "2", "3", "4", "5", "6", "7", "8+"].map((v) => (
                <option key={v} value={v}>{v}</option>
              ))}
            </select>
          </label>
          )}
          <label style={{ ...LS, marginBottom: 0 }}>
            Rarity{" "}
            <select value={rarity} onChange={(e) => setRarity(e.target.value)} style={selectStyle}>
              {["Any", ...LIBRARY_RARITIES].map((v) => (
                <option key={v} value={v}>{v}</option>
              ))}
            </select>
          </label>
          <label style={{ ...LS, marginBottom: 0 }}>
            Set{" "}
            <select value={set} onChange={(e) => setSet(e.target.value)} style={selectStyle}>
              <option value="Any">Any</option>
              {sets.map(([id, label]) => (
                <option key={id} value={id}>{label}</option>
              ))}
            </select>
          </label>
          <label style={{ ...LS, marginBottom: 0 }}>
            Sort{" "}
            <select value={sort} onChange={(e) => setSort(e.target.value)} style={selectStyle}>
              <option value="set">Set number</option>
              <option value="energy">Energy</option>
              <option value="name">Name</option>
            </select>
          </label>
          <LibraryChip active={onlyInDeck} color={COLOR.in} onClick={() => setOnlyInDeck((v) => !v)}>
            In my deck
          </LibraryChip>
          <button onClick={resetFilters} style={{ ...BS, marginLeft: "auto", padding: `${SPACE.xs}px ${SPACE.md}px`, fontSize: FONT.xs, background: "transparent", border: `1px solid ${COLOR.borderSubtle}`, color: COLOR.textSubtle }}>
            Reset filters
          </button>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div style={{ padding: 30, textAlign: "center", color: COLOR.textSubtle, fontSize: FONT.md, border: `1px dashed ${T.border}`, borderRadius: RADIUS.lg }}>
          No cards match these filters.
        </div>
      ) : (
        <div className="library-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(118px, 1fr))", gap: "14px 10px" }}>
          {visible.map((card) => {
            const key = normalizeName(deckNameOf(card));
            const section = deckSectionForCard(card, target);
            const count = counts[section].get(key) || 0;
            const [canAdd, addTitle] = describeAdd(card);
            const isChampion = counts.champion.has(key);
            return (
              <LibraryCardTile
                key={card.id || card.name}
                card={card}
                count={count}
                section={section}
                canAdd={canAdd}
                addTitle={addTitle}
                onAdd={() => addCard(card)}
                onRemove={() => removeCard(card)}
                onChampion={isChampionCandidate(card) ? () => setChampion(card) : null}
                isChampion={isChampion}
                theme={T}
              />
            );
          })}
        </div>
      )}

      {filtered.length > limit && (
        <button
          onClick={() => setLimit((l) => l + LIBRARY_PAGE)}
          style={{ ...BS, alignSelf: "center", padding: `${SPACE.md}px ${SPACE.xxl}px`, background: T.gradient, boxShadow: "inset 0 1px 0 rgba(255,255,255,0.18)" }}
        >
          Show more ({filtered.length - limit} left)
        </button>
      )}
    </div>
  );
}

// ── SHARED STYLES ──────────────────────────────────────────────────────────
const LS = {
  display: "block",
  fontSize: FONT.xs,
  color: COLOR.textSubtle,
  marginBottom: SPACE.xs,
  fontFamily: FONT_FAMILY.display,
  fontWeight: 500,
};
const IS = {
  width: "100%",
  background: "rgba(255,255,255,0.03)",
  border: `1px solid ${COLOR.borderSubtle}`,
  borderRadius: RADIUS.md,
  padding: `${SPACE.md}px ${SPACE.lg}px`,
  color: COLOR.text,
  fontSize: FONT.base,
  fontFamily: FONT_FAMILY.display,
  outline: "none",
  boxSizing: "border-box",
};
const BS = {
  padding: `${SPACE.md}px ${SPACE.xl}px`,
  borderRadius: RADIUS.md,
  cursor: "pointer",
  color: COLOR.text,
  fontSize: FONT.md,
  fontFamily: FONT_FAMILY.display,
  fontWeight: 600,
  lineHeight: 1.2,
  border: "none",
};

function Box({ title, children, theme }) {
  const T = theme || {};
  return (
    <div
      style={{
        background: COLOR.panel,
        border: `1px solid ${COLOR.borderSubtle}`,
        borderRadius: RADIUS.lg,
        padding: SPACE.xl,
      }}
    >
      {title && (
        <h3
          style={{
            margin: `0 0 ${SPACE.lg}px`,
            fontSize: FONT.md,
            fontWeight: 600,
            color: COLOR.text,
          }}
        >
          {title}
        </h3>
      )}
      {children}
    </div>
  );
}

// ── SAMPLE ─────────────────────────────────────────────────────────────────
const SAMPLE = `Legend:
1 Irelia, Blade Dancer
Champion:
1 Irelia, Fervent
MainDeck:
1 Irelia, Fervent
3 Defy
2 Charm
3 En Garde
3 Defiant Dance
3 Lonely Poro
3 Tideturner
1 The Syren
3 Guardian Angel
1 Zhonya's Hourglass
3 Discipline
2 Flash
2 Ride the Wind
1 Hard Bargain
2 Not So Fast
2 Desert's Call
2 Boots of Swiftness
3 Stellacorn Herder
Battlefields:
1 Targon's Peak
1 Sunken Temple
1 Treasure Hoard
Runes:
6 Chaos Rune
6 Calm Rune
Sideboard:
2 Adaptatron
2 Vex, Cheerless
1 Rebuke
1 Hard Bargain
1 Zhonya's Hourglass
1 Charm`;



const GUIDE_STATE_KEY = "riftbound-guide-builder-state-v1";

function sanitizeGuideState(value) {
  if (!value || typeof value !== "object") return null;

  return {
    version: 1,
    deckName: typeof value.deckName === "string" ? value.deckName : "Kuvi's Irelia",
    author: typeof value.author === "string" ? value.author : "Kuvi",
    deckText: typeof value.deckText === "string" ? value.deckText : SAMPLE,
    matchups: Array.isArray(value.matchups) ? value.matchups : [],
    tab: value.tab === "preview" ? "preview" : "build",
    panel: ["matchups", "library"].includes(value.panel) ? value.panel : "deck",
    savedAt: typeof value.savedAt === "string" ? value.savedAt : null,
  };
}

function loadGuideState() {
  if (typeof window === "undefined") return null;

  try {
    const raw = window.localStorage.getItem(GUIDE_STATE_KEY);
    if (!raw) return null;
    return sanitizeGuideState(JSON.parse(raw));
  } catch (err) {
    console.warn("Could not load saved guide state:", err);
    return null;
  }
}

// ── GUIDE LIBRARY ──────────────────────────────────────────────────────────
// All guides live in one localStorage entry:
//   { activeId, order: [id, ...], guides: { [id]: guideState } }
// The old single-guide key is migrated into the library on first load.
const GUIDE_LIBRARY_KEY = "siderift-guides-v1";

function newGuideId() {
  return `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function blankGuideState(author = "") {
  return {
    version: 1,
    deckName: "New guide",
    author,
    deckText: EMPTY_DECK_TEXT,
    matchups: [],
    tab: "build",
    panel: "deck",
    savedAt: new Date().toISOString(),
  };
}

function loadGuideLibrary() {
  try {
    const raw = window.localStorage.getItem(GUIDE_LIBRARY_KEY);
    if (raw) {
      const lib = JSON.parse(raw);
      const guides = {};
      for (const id of Array.isArray(lib?.order) ? lib.order : []) {
        const state = sanitizeGuideState(lib.guides?.[id]);
        if (state) guides[id] = state;
      }
      const order = Object.keys(guides);
      if (order.length) {
        const deleted = lib.deleted && typeof lib.deleted === "object" ? lib.deleted : {};
        return { activeId: guides[lib.activeId] ? lib.activeId : order[0], order, guides, deleted };
      }
    }
  } catch (err) {
    console.warn("Could not load saved guides:", err);
  }

  // First run (or unreadable data): start from the old single guide if any,
  // otherwise from the sample deck.
  const id = newGuideId();
  const legacy = loadGuideState();
  const first = legacy || sanitizeGuideState({});
  return { activeId: id, order: [id], guides: { [id]: first }, deleted: {} };
}

// Guide content without UI-only fields, used to decide whether something
// was really edited (only real edits move `savedAt`, which decides which
// copy wins when syncing between devices).
function guideContentKey(state) {
  if (!state) return "";
  const { savedAt, tab, panel, ...content } = state;
  return JSON.stringify(content);
}

function saveGuideLibrary(lib) {
  window.localStorage.setItem(GUIDE_LIBRARY_KEY, JSON.stringify(lib));
}

function guideSummaries(lib) {
  return lib.order.map((id) => {
    const g = lib.guides[id];
    const deck = parseDecklist(g.deckText || "");
    const legend = deck.legend[0]?.name || "";
    return {
      id,
      name: g.deckName?.trim() || "Untitled guide",
      legend,
      champion: deck.champion[0]?.name || "",
      mainCount: deck.mainDeck.reduce((n, c) => n + c.count, 0),
      matchups: g.matchups?.length || 0,
      savedAt: g.savedAt,
    };
  });
}

function downloadTextFile(filename, text, type = "application/json") {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.download = filename;
  link.href = url;
  link.click();
  URL.revokeObjectURL(url);
}

async function waitForPreviewAssets(root) {
  if (document.fonts?.ready) {
    try {
      await document.fonts.ready;
    } catch (_) {}
  }

  const imgs = Array.from(root.querySelectorAll("img"));

  await Promise.all(
    imgs.map(
      (img) =>
        new Promise((resolve) => {
          let done = false;
          const finish = async () => {
            if (done) return;
            done = true;
            try {
              if (img.decode) await img.decode();
            } catch (_) {}
            resolve();
          };

          if (img.complete) finish();
          else {
            img.addEventListener("load", finish, { once: true });
            img.addEventListener("error", finish, { once: true });
          }
        })
    )
  );

  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

// ── TOP BAR ────────────────────────────────────────────────────────────────
function formatSavedAt(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString([], { day: "numeric", month: "short" });
}

function AccountMenu({ user, status, onSignIn, onSignOut, onSyncNow }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onPointer = (event) => {
      if (ref.current && !ref.current.contains(event.target)) setOpen(false);
    };
    const onKey = (event) => event.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!user) {
    return (
      <button
        onClick={onSignIn}
        title="Save your guides to your Discord account"
        style={{ ...BS, display: "flex", alignItems: "center", gap: SPACE.sm, whiteSpace: "nowrap", padding: `${SPACE.sm}px ${SPACE.lg}px`, background: "#5865F2", boxShadow: "inset 0 1px 0 rgba(255,255,255,0.2)" }}
      >
        <Icon name="discord" size={16} />
        Sign in
      </button>
    );
  }

  const statusColor = status.kind === "error" ? COLOR.dangerText : status.kind === "syncing" ? COLOR.textMuted : COLOR.good;

  return (
    <div ref={ref} style={{ position: "relative" }}>
      <button
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={status.text}
        style={{
          ...BS,
          display: "flex",
          alignItems: "center",
          gap: SPACE.sm,
          padding: `${SPACE.xs}px ${SPACE.md}px ${SPACE.xs}px ${SPACE.xs}px`,
          background: open ? COLOR.surfaceHover : COLOR.surface,
          border: `1px solid ${open ? COLOR.borderStrong : COLOR.borderSubtle}`,
        }}
      >
        <span style={{ position: "relative", display: "inline-flex" }}>
          {user.avatar ? (
            <img src={user.avatar} alt="" width={26} height={26} style={{ borderRadius: "50%", display: "block" }} />
          ) : (
            <span style={{ width: 26, height: 26, borderRadius: "50%", display: "grid", placeItems: "center", background: "#5865F2" }}>
              <Icon name="discord" size={14} />
            </span>
          )}
          <span style={{ position: "absolute", right: -1, bottom: -1, width: 9, height: 9, borderRadius: "50%", background: statusColor, border: `2px solid ${COLOR.menuBg}` }} />
        </span>
        <span style={{ maxWidth: 120, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{user.name}</span>
      </button>

      {open && (
        <div role="menu" style={{ position: "absolute", right: 0, top: `calc(100% + ${SPACE.xs}px)`, zIndex: 50, width: 260, padding: SPACE.xs, borderRadius: RADIUS.lg, background: COLOR.menuBg, boxShadow: SHADOW.menu }}>
          <div style={{ padding: `${SPACE.sm}px ${SPACE.md}px` }}>
            <div style={{ fontSize: FONT.md, fontWeight: 600, color: COLOR.text }}>{user.name}</div>
            <div style={{ display: "flex", alignItems: "center", gap: SPACE.xs, marginTop: SPACE.xxs, fontSize: FONT.xs, color: statusColor }}>
              <span style={{ width: 6, height: 6, borderRadius: "50%", background: "currentColor" }} />
              {status.text}
            </div>
          </div>
          <div style={{ height: 1, margin: `${SPACE.xs}px 0`, background: COLOR.borderSubtle }} />
          {[
            ["Sync now", "Fetch changes from your other devices", onSyncNow],
            ["Sign out", "Your guides stay saved in your account", onSignOut],
          ].map(([label, hint, fn]) => (
            <button
              key={label}
              role="menuitem"
              onClick={() => {
                setOpen(false);
                fn();
              }}
              className="file-menu-item"
              style={{ display: "block", width: "100%", textAlign: "left", padding: `${SPACE.sm}px ${SPACE.md}px`, borderRadius: RADIUS.sm, border: "none", background: "transparent", cursor: "pointer", fontFamily: FONT_FAMILY.display }}
            >
              <div style={{ fontSize: FONT.md, fontWeight: 600, color: COLOR.text }}>{label}</div>
              <div style={{ fontSize: FONT.xs, color: COLOR.textSubtle, marginTop: SPACE.xxs }}>{hint}</div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function GuidesMenu({ guides, activeId, onSwitch, onNew, onDuplicate, onDelete, theme, signedIn }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const active = guides.find((g) => g.id === activeId);

  useEffect(() => {
    if (!open) return undefined;
    const onPointer = (event) => {
      if (ref.current && !ref.current.contains(event.target)) setOpen(false);
    };
    const onKey = (event) => event.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const act = (fn) => () => {
    setOpen(false);
    fn();
  };

  return (
    <div ref={ref} style={{ position: "relative" }}>
      <button
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Switch between your saved guides"
        style={{
          ...BS,
          display: "flex",
          alignItems: "center",
          gap: SPACE.sm,
          maxWidth: 260,
          padding: `${SPACE.sm}px ${SPACE.lg}px`,
          background: open ? COLOR.surfaceHover : COLOR.surface,
          border: `1px solid ${open ? COLOR.borderStrong : COLOR.borderSubtle}`,
        }}
      >
        <span style={{ color: COLOR.textSubtle, fontWeight: 500 }}>Guide</span>
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{active?.name || "Untitled guide"}</span>
        <span style={{ fontSize: FONT.xs, opacity: 0.6 }}>▾</span>
      </button>

      {open && (
        <div
          role="menu"
          style={{
            position: "absolute",
            right: 0,
            top: `calc(100% + ${SPACE.xs}px)`,
            zIndex: 50,
            width: 320,
            padding: SPACE.xs,
            borderRadius: RADIUS.lg,
            background: COLOR.menuBg,
            boxShadow: SHADOW.menu,
          }}
        >
          <div style={{ padding: `${SPACE.sm}px ${SPACE.md}px ${SPACE.xs}px`, fontSize: FONT.xs, fontWeight: 600, color: COLOR.textSubtle, textTransform: "uppercase", letterSpacing: 0.4 }}>
            Your guides · {guides.length}
          </div>
          <div style={{ maxHeight: 340, overflowY: "auto" }}>
            {guides.map((g) => {
              const isActive = g.id === activeId;
              return (
                <div key={g.id} style={{ display: "flex", alignItems: "center", gap: SPACE.xs }}>
                  <button
                    role="menuitemradio"
                    aria-checked={isActive}
                    onClick={act(() => onSwitch(g.id))}
                    className="file-menu-item"
                    style={{
                      flex: 1,
                      minWidth: 0,
                      display: "flex",
                      alignItems: "center",
                      gap: SPACE.md,
                      textAlign: "left",
                      padding: `${SPACE.sm}px ${SPACE.md}px`,
                      borderRadius: RADIUS.sm,
                      border: "none",
                      background: isActive ? COLOR.surfaceHover : "transparent",
                      cursor: "pointer",
                      fontFamily: FONT_FAMILY.display,
                    }}
                  >
                    <span style={{ width: 8, height: 8, borderRadius: "50%", flexShrink: 0, background: isActive ? theme.accent : "transparent", border: isActive ? "none" : `1px solid ${COLOR.borderStrong}` }} />
                    <span style={{ minWidth: 0, flex: 1 }}>
                      <span style={{ display: "block", fontSize: FONT.md, fontWeight: 600, color: COLOR.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{g.name}</span>
                      <span style={{ display: "block", fontSize: FONT.xs, color: COLOR.textSubtle, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {[g.legend.split(",")[0], `${g.matchups} matchup${g.matchups === 1 ? "" : "s"}`, formatSavedAt(g.savedAt)].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                  </button>
                  <button
                    onClick={act(() => onDelete(g.id))}
                    title={`Delete “${g.name}”`}
                    aria-label={`Delete ${g.name}`}
                    style={{ ...iconButtonStyle(COLOR.textSubtle), width: 28, height: 28, background: "transparent", border: "none", flexShrink: 0 }}
                  >
                    <Icon name="trash" size={14} />
                  </button>
                </div>
              );
            })}
          </div>
          <div style={{ height: 1, margin: `${SPACE.xs}px 0`, background: COLOR.borderSubtle }} />
          {[
            ["New guide", "Start from an empty deck", onNew],
            ["Duplicate this guide", "Copy it to try a variation", onDuplicate],
          ].map(([label, hint, fn]) => (
            <button
              key={label}
              role="menuitem"
              onClick={act(fn)}
              className="file-menu-item"
              style={{ display: "block", width: "100%", textAlign: "left", padding: `${SPACE.sm}px ${SPACE.md}px`, borderRadius: RADIUS.sm, border: "none", background: "transparent", cursor: "pointer", fontFamily: FONT_FAMILY.display }}
            >
              <div style={{ fontSize: FONT.md, fontWeight: 600, color: COLOR.text }}>{label}</div>
              <div style={{ fontSize: FONT.xs, color: COLOR.textSubtle, marginTop: SPACE.xxs }}>{hint}</div>
            </button>
          ))}
          <div style={{ padding: `${SPACE.sm}px ${SPACE.md}px`, fontSize: FONT.xs, color: COLOR.textFaint, lineHeight: 1.4 }}>
            {signedIn
              ? "Guides are saved automatically to your Discord account."
              : cloudEnabled
                ? "Saved in this browser only. Sign in with Discord to keep them safe."
                : "Guides are saved automatically in this browser only."}
          </div>
        </div>
      )}
    </div>
  );
}

function FileMenu({ theme, status, onExport, onImport }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onPointer = (event) => {
      if (ref.current && !ref.current.contains(event.target)) setOpen(false);
    };
    const onKey = (event) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const run = (action) => () => {
    setOpen(false);
    action();
  };

  const items = [
    { label: "Export guide…", hint: "Download this guide as a backup file", action: onExport },
    { label: "Import guide…", hint: "Add a guide from a backup file", action: onImport },
  ];

  return (
    <div ref={ref} style={{ position: "relative" }}>
      <button
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        style={{
          ...BS,
          display: "flex",
          alignItems: "center",
          gap: SPACE.sm,
          padding: `${SPACE.sm}px ${SPACE.lg}px`,
          background: open ? COLOR.surfaceHover : COLOR.surface,
          border: `1px solid ${open ? COLOR.borderStrong : COLOR.borderSubtle}`,
        }}
      >
        File <span style={{ fontSize: FONT.xs, opacity: 0.6 }}>▾</span>
      </button>

      {open && (
        <div
          role="menu"
          style={{
            position: "absolute",
            right: 0,
            top: `calc(100% + ${SPACE.xs}px)`,
            zIndex: 50,
            minWidth: 220,
            padding: SPACE.xs,
            borderRadius: RADIUS.lg,
            background: COLOR.menuBg,
            border: "none",
            boxShadow: SHADOW.menu,
          }}
        >
          {items.map((item, index) =>
            item.divider ? (
              <div key={`d-${index}`} style={{ height: 1, margin: `${SPACE.xs}px 0`, background: COLOR.borderSubtle }} />
            ) : (
              <button
                key={item.label}
                role="menuitem"
                onClick={run(item.action)}
                className="file-menu-item"
                style={{
                  display: "block",
                  width: "100%",
                  textAlign: "left",
                  padding: `${SPACE.sm}px ${SPACE.md}px`,
                  borderRadius: RADIUS.sm,
                  border: "none",
                  background: "transparent",
                  cursor: "pointer",
                  fontFamily: FONT_FAMILY.display,
                }}
              >
                <div style={{ fontSize: FONT.md, fontWeight: 700, color: item.danger ? COLOR.dangerText : COLOR.text }}>{item.label}</div>
                <div style={{ fontSize: FONT.xs, color: COLOR.textSubtle, marginTop: SPACE.xxs }}>{item.hint}</div>
              </button>
            )
          )}
          {status && (
            <div
              style={{
                marginTop: SPACE.xs,
                padding: `${SPACE.sm}px ${SPACE.md}px`,
                borderTop: `1px solid ${COLOR.borderSubtle}`,
                fontSize: FONT.xs,
                color: COLOR.textSubtle,
              }}
            >
              {status}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ViewTabs({ tab, setTab, theme }) {
  return (
    <div
      role="tablist"
      aria-label="View"
      style={{
        display: "flex",
        gap: SPACE.xxs,
        padding: SPACE.xxs,
        borderRadius: RADIUS.md + 2,
        background: "rgba(255,255,255,0.04)",
        border: `1px solid ${COLOR.borderSubtle}`,
      }}
    >
      {[
        ["decks", "My decks"],
        ["build", "Build"],
        ["preview", "Preview"],
      ].map(([key, label]) => {
        const active = tab === key;
        return (
          <button
            key={key}
            role="tab"
            aria-selected={active}
            onClick={() => setTab(key)}
            style={{
              ...BS,
              minWidth: 92,
              padding: `${SPACE.sm}px ${SPACE.xl}px`,
              background: active ? "rgba(255,255,255,0.1)" : "transparent",
              boxShadow: active ? "0 1px 2px rgba(0,0,0,0.4), inset 0 1px 0 rgba(255,255,255,0.06)" : "none",
              color: active ? COLOR.text : COLOR.textMuted,
            }}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

// ── DECK IMPORT ────────────────────────────────────────────────────────────
function DeckImportDialog({ initialMode = "code", deckText, ready, onApply, onClose, theme }) {
  const T = theme || {};
  const [mode, setMode] = useState(initialMode);
  const [code, setCode] = useState("");
  const [text, setText] = useState(deckText);
  const [error, setError] = useState("");
  const inputRef = useRef(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, [mode]);

  useEffect(() => {
    const onKey = (event) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const importCode = () => {
    setError("");
    if (!ready) {
      setError("Card data is still loading — try again in a moment.");
      return;
    }
    try {
      const { text: decoded, missing } = deckTextFromCode(code);
      onApply(
        decoded,
        missing.length ? `Deck imported — ${missing.length} unknown card${missing.length === 1 ? "" : "s"} skipped` : "Deck imported"
      );
    } catch (err) {
      setError(err.message || String(err));
    }
  };

  const applyText = () => {
    const sections = parseDecklist(text);
    if (!Object.values(sections).some((list) => list.length)) {
      setError("No cards found. Use section headers like “MainDeck:” and lines like “3 Defy”.");
      return;
    }
    onApply(text, "Decklist updated");
  };

  const tabStyle = (active) => ({
    ...BS,
    flex: 1,
    padding: `${SPACE.sm}px ${SPACE.lg}px`,
    background: active ? "rgba(255,255,255,0.1)" : "transparent",
    boxShadow: active ? "0 1px 2px rgba(0,0,0,0.4), inset 0 1px 0 rgba(255,255,255,0.06)" : "none",
    color: active ? COLOR.text : COLOR.textMuted,
  });

  return (
    <div
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 100,
        display: "grid",
        placeItems: "center",
        padding: SPACE.xl,
        background: "rgba(4,7,12,0.7)",
        backdropFilter: "blur(4px)",
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="deck-import-title"
        style={{
          width: "min(560px, 100%)",
          maxHeight: "calc(100vh - 48px)",
          display: "flex",
          flexDirection: "column",
          background: COLOR.menuBg,
          border: `1px solid ${COLOR.borderStrong}`,
          borderRadius: RADIUS.xl,
          boxShadow: "0 24px 64px rgba(0,0,0,0.6)",
          padding: SPACE.xxl,
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: SPACE.lg, marginBottom: SPACE.lg }}>
          <div>
            <h2 id="deck-import-title" style={{ margin: 0, fontSize: FONT.xl, fontWeight: 700, color: COLOR.text }}>
              Import deck
            </h2>
            <div style={{ marginTop: SPACE.xs, fontSize: FONT.sm, color: COLOR.textSubtle }}>
              Replaces your current decklist. Matchups are kept.
            </div>
          </div>
          <button onClick={onClose} aria-label="Close" style={{ ...BS, padding: `${SPACE.xs}px ${SPACE.md}px`, background: "transparent", color: COLOR.textMuted, fontSize: FONT.lg }}>
            ✕
          </button>
        </div>

        <div role="tablist" style={{ display: "flex", gap: SPACE.xxs, padding: SPACE.xxs, marginBottom: SPACE.lg, borderRadius: RADIUS.md + 2, background: "rgba(255,255,255,0.04)", border: `1px solid ${COLOR.borderSubtle}` }}>
          <button role="tab" aria-selected={mode === "code"} onClick={() => { setMode("code"); setError(""); }} style={tabStyle(mode === "code")}>
            Deck code
          </button>
          <button role="tab" aria-selected={mode === "text"} onClick={() => { setMode("text"); setError(""); }} style={tabStyle(mode === "text")}>
            Text list
          </button>
        </div>

        {mode === "code" ? (
          <>
            <label style={LS} htmlFor="deck-code-input">Deck code</label>
            <textarea
              id="deck-code-input"
              ref={inputRef}
              value={code}
              onChange={(event) => setCode(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  importCode();
                }
              }}
              rows={4}
              spellCheck={false}
              placeholder="e.g. CIAAAAAAAAAQCAAAA4AACAIAABMQ…"
              style={{ ...IS, resize: "none", fontFamily: FONT_FAMILY.mono, fontSize: FONT.sm, wordBreak: "break-all" }}
            />
            <div style={{ marginTop: SPACE.sm, fontSize: FONT.sm, color: COLOR.textSubtle, lineHeight: 1.5 }}>
              On{" "}
              <a href="https://piltoverarchive.com/decks" target="_blank" rel="noreferrer" style={{ color: T.accent || COLOR.gold }}>
                Piltover Archive
              </a>
              , open a deck and copy its deck code, then paste it here. Codes from other apps that use the same format work too.
            </div>
          </>
        ) : (
          <>
            <label style={LS} htmlFor="deck-text-input">Decklist</label>
            <textarea
              id="deck-text-input"
              ref={inputRef}
              value={text}
              onChange={(event) => setText(event.target.value)}
              rows={16}
              spellCheck={false}
              style={{ ...IS, resize: "vertical", fontFamily: FONT_FAMILY.mono, fontSize: FONT.sm + 1, lineHeight: 1.6, minHeight: 200 }}
            />
            <div style={{ marginTop: SPACE.sm, fontSize: FONT.sm, color: COLOR.textSubtle, lineHeight: 1.5 }}>
              One card per line (“3 Defy”) under the headers Legend, Champion, MainDeck, Battlefields, Runes and Sideboard.
            </div>
          </>
        )}

        {error && (
          <div role="alert" style={{ marginTop: SPACE.md, padding: `${SPACE.sm}px ${SPACE.md}px`, borderRadius: RADIUS.md, background: "rgba(239,68,68,0.1)", border: "1px solid rgba(239,68,68,0.3)", color: COLOR.dangerText, fontSize: FONT.sm }}>
            {error}
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: SPACE.sm, marginTop: SPACE.xl }}>
          <button onClick={onClose} style={{ ...BS, background: COLOR.surface, border: `1px solid ${COLOR.borderStrong}` }}>
            Cancel
          </button>
          <button
            onClick={mode === "code" ? importCode : applyText}
            style={{ ...BS, background: T.gradient, boxShadow: "inset 0 1px 0 rgba(255,255,255,0.18)" }}
          >
            {mode === "code" ? "Import deck" : "Apply list"}
          </button>
        </div>
      </div>
    </div>
  );
}

function DeckSummary({ parsed, ready, onCreate, onImport, onEditText, onCopyCode, theme }) {
  const T = theme || {};
  const sum = (list) => list.reduce((total, card) => total + card.count, 0);
  const legendEntry = parsed.legend[0];
  const legendCard = ready && legendEntry ? lookupCard(legendEntry.name, "Legend") : null;
  const stats = [
    ["Main", sum(parsed.mainDeck)],
    ["Side", sum(parsed.sideboard)],
    ["Fields", sum(parsed.battlefields)],
    ["Runes", sum(parsed.runes)],
  ];

  return (
    <div>
      {legendEntry ? (
        <div style={{ display: "flex", alignItems: "center", gap: SPACE.lg, marginBottom: SPACE.lg }}>
          <div style={{ display: "flex", gap: SPACE.xs, flexShrink: 0 }}>
            <CardImage name={legendEntry.name} wantedType="Legend" w={46} h={64} radius={RADIUS.sm} title="Legend" />
            {parsed.champion[0] && <CardImage name={parsed.champion[0].name} w={46} h={64} radius={RADIUS.sm} title={`Champion: ${parsed.champion[0].name}`} />}
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: FONT.base, fontWeight: 600, color: COLOR.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {legendCard ? getLegendTitle(legendCard) : legendEntry.name.split(",")[0]}
            </div>
            <div style={{ fontSize: FONT.sm, color: COLOR.textSubtle, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {legendCard ? getLegendSubtitle(legendCard) : legendEntry.name.split(",").slice(1).join(",").trim()}
            </div>
            {parsed.champion[0] && (
              <div style={{ fontSize: FONT.xs, color: COLOR.textMuted, marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                Champion: {parsed.champion[0].name.split(",").slice(1).join(",").trim() || parsed.champion[0].name}
              </div>
            )}
            {parsed.runes.length > 0 && (
              <div style={{ display: "flex", gap: SPACE.xs, marginTop: SPACE.sm }}>
                {parsed.runes.map((r) => {
                  const domain = r.name.replace(/\s*rune\s*/i, "").trim();
                  return (
                    <span key={r.name} style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: FONT.xs, color: COLOR.textMuted }}>
                      <RuneIcon domain={domain} size={14} title={r.name} />
                      {r.count}
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div style={{ marginBottom: SPACE.lg, fontSize: FONT.sm, color: COLOR.textSubtle }}>No deck yet. Create one or import a deck code.</div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: SPACE.xs, marginBottom: SPACE.lg }}>
        {stats.map(([label, value]) => (
          <div key={label} style={{ padding: `${SPACE.sm}px ${SPACE.sm}px`, borderRadius: RADIUS.md, background: COLOR.surface, border: `1px solid ${COLOR.borderFaint}` }}>
            <div style={{ fontSize: FONT.xxs, color: COLOR.textSubtle }}>{label}</div>
            <div style={{ fontSize: FONT.base, fontWeight: 700, color: COLOR.text, fontVariantNumeric: "tabular-nums" }}>{value}</div>
          </div>
        ))}
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: SPACE.sm }}>
        <button onClick={onCreate} title="Start an empty deck and pick a Legend" style={{ ...BS, background: T.gradient, boxShadow: "inset 0 1px 0 rgba(255,255,255,0.18)" }}>
          Create deck
        </button>
        <button onClick={onImport} title="Paste a deck code or text list" style={{ ...BS, background: T.gradient, boxShadow: "inset 0 1px 0 rgba(255,255,255,0.18)" }}>
          Import deck
        </button>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: SPACE.sm, marginTop: SPACE.sm }}>
        <button onClick={onEditText} style={{ ...BS, fontSize: FONT.sm, background: COLOR.surface, border: `1px solid ${COLOR.borderSubtle}` }}>
          Edit as text
        </button>
        <button onClick={onCopyCode} disabled={!ready} style={{ ...BS, fontSize: FONT.sm, background: COLOR.surface, border: `1px solid ${COLOR.borderSubtle}` }}>
          Copy deck code
        </button>
      </div>
    </div>
  );
}

// ── MY DECKS ───────────────────────────────────────────────────────────────
function MyDecksPage({ guides, activeId, ready, signedIn, onOpen, onCreate, onDuplicate, onDelete, onSignIn, theme }) {
  const T = theme || {};
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const list = guides.filter((g) => !q || `${g.name} ${g.legend} ${g.champion}`.toLowerCase().includes(q));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: SPACE.xl }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", gap: SPACE.lg, flexWrap: "wrap" }}>
        <div>
          <h1 style={{ margin: 0, fontSize: FONT.xl + 8, fontWeight: 700, letterSpacing: -0.4, color: COLOR.text }}>My decks</h1>
          <div style={{ marginTop: SPACE.xs, fontSize: FONT.sm, color: COLOR.textSubtle, display: "flex", alignItems: "center", gap: SPACE.sm, flexWrap: "wrap" }}>
            {guides.length} saved deck{guides.length === 1 ? "" : "s"} ·{" "}
            {signedIn ? (
              <span style={{ color: COLOR.good }}>Saved to your Discord account</span>
            ) : cloudEnabled ? (
              <>
                <span>Saved in this browser only</span>
                <button onClick={onSignIn} style={{ ...BS, display: "inline-flex", alignItems: "center", gap: 6, padding: `2px ${SPACE.md}px`, fontSize: FONT.xs, background: "#5865F2" }}>
                  <Icon name="discord" size={13} /> Sign in to keep them safe
                </button>
              </>
            ) : (
              <span>Saved in this browser</span>
            )}
          </div>
        </div>
        <div style={{ display: "flex", gap: SPACE.sm, alignItems: "center" }}>
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search decks…" aria-label="Search decks" style={{ ...IS, width: 220 }} />
          <button onClick={onCreate} style={{ ...BS, background: T.gradient, boxShadow: "inset 0 1px 0 rgba(255,255,255,0.18)", whiteSpace: "nowrap" }}>
            + Create deck
          </button>
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(250px, 1fr))", gap: SPACE.lg }}>
        {list.map((g) => {
          const legendCard = ready && g.legend ? lookupCard(g.legend, "Legend") : null;
          const isActive = g.id === activeId;
          return (
            <div
              key={g.id}
              style={{
                position: "relative",
                display: "flex",
                flexDirection: "column",
                borderRadius: RADIUS.lg,
                overflow: "hidden",
                background: COLOR.panel,
                border: `1px solid ${isActive ? T.borderBright || COLOR.borderStrong : COLOR.borderSubtle}`,
              }}
            >
              <button
                onClick={() => onOpen(g.id)}
                title={`Open ${g.name}`}
                style={{ all: "unset", cursor: "pointer", display: "block" }}
              >
                <div style={{ position: "relative", height: 132, overflow: "hidden", background: COLOR.panelRaised }}>
                  {legendCard?.imageUrl && (
                    <img
                      src={proxiedImageUrl(legendCard.imageUrl)}
                      alt=""
                      style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", objectPosition: "center 18%", transform: "scale(1.25)", opacity: 0.85 }}
                    />
                  )}
                  <div style={{ position: "absolute", inset: 0, background: `linear-gradient(180deg, transparent 30%, ${COLOR.bg} 100%)` }} />
                  <div style={{ position: "absolute", left: SPACE.md, bottom: SPACE.sm, display: "flex", gap: SPACE.xs }}>
                    {(legendCard?.domain || []).map((d) => (
                      <RuneIcon key={d} domain={d} size={20} title={d} />
                    ))}
                  </div>
                  {g.champion && (
                    <div style={{ position: "absolute", right: SPACE.md, bottom: -18 }}>
                      <CardImage name={g.champion} w={50} h={70} radius={RADIUS.sm} title={`Champion: ${g.champion}`} />
                    </div>
                  )}
                  {isActive && (
                    <span style={{ position: "absolute", top: SPACE.sm, left: SPACE.sm, padding: `2px ${SPACE.sm}px`, borderRadius: RADIUS.pill, fontSize: FONT.xxs, fontWeight: 600, background: "rgba(0,0,0,0.6)", color: COLOR.text }}>
                      Open now
                    </span>
                  )}
                </div>
                <div style={{ padding: `${SPACE.md}px ${SPACE.lg}px ${SPACE.lg}px` }}>
                  <div style={{ fontSize: FONT.base, fontWeight: 700, color: COLOR.text, paddingRight: 56, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{g.name}</div>
                  <div style={{ fontSize: FONT.xs, color: COLOR.textSubtle, marginTop: 2, paddingRight: 56, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {legendCard ? getLegendFullName(legendCard) : g.legend || "No Legend yet"}
                  </div>
                  <div style={{ display: "flex", gap: SPACE.md, marginTop: SPACE.md, fontSize: FONT.xs, color: COLOR.textMuted }}>
                    <span>{g.mainCount}/40 cards</span>
                    <span>{g.matchups} matchup{g.matchups === 1 ? "" : "s"}</span>
                    <span style={{ marginLeft: "auto", color: COLOR.textFaint }}>{formatSavedAt(g.savedAt)}</span>
                  </div>
                </div>
              </button>
              <div style={{ position: "absolute", top: SPACE.sm, right: SPACE.sm, display: "flex", gap: SPACE.xs }}>
                <button onClick={() => onDuplicate(g.id)} title="Duplicate" aria-label={`Duplicate ${g.name}`} style={{ ...BS, padding: `3px ${SPACE.sm}px`, fontSize: FONT.xs, background: "rgba(0,0,0,0.55)" }}>
                  Copy
                </button>
                <button onClick={() => onDelete(g.id)} title="Delete" aria-label={`Delete ${g.name}`} style={{ ...iconButtonStyle(COLOR.dangerText), width: 26, height: 26, background: "rgba(0,0,0,0.55)", border: "none" }}>
                  <Icon name="trash" size={13} />
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {list.length === 0 && <div style={{ padding: 30, textAlign: "center", color: COLOR.textSubtle }}>No decks match “{query}”.</div>}
    </div>
  );
}

// Faint gilded arcane circle behind the app — decoration only.
function RiftSigil() {
  const ticks = Array.from({ length: 48 }, (_, i) => i * 7.5);
  const hex = Array.from({ length: 6 }, (_, i) => {
    const a = (Math.PI / 3) * i - Math.PI / 2;
    return `${500 + 300 * Math.cos(a)},${500 + 300 * Math.sin(a)}`;
  }).join(" ");
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 1000 1000"
      style={{
        position: "fixed",
        top: -260,
        left: "50%",
        width: 1100,
        height: 1100,
        transform: "translateX(-50%)",
        pointerEvents: "none",
        zIndex: 0,
        opacity: 0.075,
      }}
    >
      <g fill="none" stroke={COLOR.gilt} strokeWidth="1.5">
        <circle cx="500" cy="500" r="480" />
        <circle cx="500" cy="500" r="462" strokeWidth="0.75" />
        <circle cx="500" cy="500" r="380" strokeDasharray="2 10" />
        <circle cx="500" cy="500" r="300" strokeWidth="0.75" />
        <circle cx="500" cy="500" r="150" />
        <polygon points={hex} />
        <polygon points={hex} transform="rotate(30 500 500)" strokeWidth="0.75" />
        {ticks.map((deg) => (
          <line key={deg} x1="500" y1="20" x2="500" y2={deg % 30 === 0 ? 58 : 38} transform={`rotate(${deg} 500 500)`} />
        ))}
      </g>
    </svg>
  );
}

// ── MAIN APP ───────────────────────────────────────────────────────────────
export default function App() {
  const { ready, error } = useCardStore();
  const libraryRef = useRef(null);
  if (!libraryRef.current) libraryRef.current = loadGuideLibrary();
  const initialState = libraryRef.current.guides[libraryRef.current.activeId];
  const [activeGuideId, setActiveGuideId] = useState(libraryRef.current.activeId);
  const [guideList, setGuideList] = useState(() => guideSummaries(libraryRef.current));
  const [tab, setTab] = useState(initialState?.tab || "build");
  const [deckName, setDeckName] = useState(initialState?.deckName || "Kuvi's Irelia");
  const [author, setAuthor] = useState(initialState?.author || "Kuvi");
  const [deckText, setDeckText] = useState(initialState?.deckText || SAMPLE);
  const [matchups, setMatchups] = useState(initialState?.matchups || []);
  const [editing, setEditing] = useState(null);
  const [panel, setPanel] = useState(initialState?.panel || "deck");
  const [matchupQuery, setMatchupQuery] = useState("");
  const [matchupTypeFilter, setMatchupTypeFilter] = useState("All");
  const [saveStatus, setSaveStatus] = useState(initialState?.savedAt ? "Loaded saved guide" : "");
  const [flash, setFlash] = useState("");
  const [savingPng, setSavingPng] = useState(false);
  const previewRef = useRef(null);
  const importRef = useRef(null);

  const parsed = useMemo(() => parseDecklist(deckText), [deckText]);
  const [importMode, setImportMode] = useState(null); // null | "code" | "text"
  const theme = useMemo(() => deriveTheme(parsed.runes), [parsed.runes]);
  const legendCard = parsed.legend[0];
  const bgLegend = legendCard ? lookupCard(legendCard.name, "Legend") : null;

  // Name the deck after its Legend when a deck is created, or when the name
  // was still the previous Legend's (i.e. never customised).
  const renameOnLegend = useRef(false);
  const prevLegendRef = useRef(null);
  useEffect(() => {
    if (!bgLegend) return;
    const prev = prevLegendRef.current;
    prevLegendRef.current = bgLegend;
    if (prev && prev.id === bgLegend.id) return;
    const name = deckName.trim();
    const wasAuto =
      renameOnLegend.current ||
      !name ||
      name === "New guide" ||
      (prev && [getLegendTitle(prev), getLegendFullName(prev)].includes(name));
    renameOnLegend.current = false;
    if (wasAuto) setDeckName(getLegendTitle(bgLegend));
  }, [bgLegend?.id]);

  const matchupCounts = useMemo(
    () =>
      MATCHUP_TYPES.reduce(
        (counts, matchupType) => ({
          ...counts,
          [matchupType]: matchups.filter((matchup) => matchup.type === matchupType).length,
        }),
        {}
      ),
    [matchups]
  );

  const filteredMatchups = useMemo(() => {
    const query = matchupQuery.trim().toLowerCase();

    return matchups
      .map((matchup, index) => ({ matchup, index }))
      .filter(({ matchup }) => {
        if (matchupTypeFilter !== "All" && matchup.type !== matchupTypeFilter) return false;
        if (!query) return true;

        const legendNames = getMatchupLegends(matchup, bgLegend).map(getLegendFullName);
        const goingSecond = getGoingSecondPlan(matchup);
        const swapNames = [
          ...(matchup.out || []),
          ...(matchup.in || []),
          ...goingSecond.out,
          ...goingSecond.in,
        ].map((card) => card.name);
        const searchable = [
          matchup.deckName,
          matchup.type,
          matchup.notes,
          ...legendNames,
          ...swapNames,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();

        return searchable.includes(query);
      });
  }, [matchups, matchupQuery, matchupTypeFilter, ready, bgLegend?.id]);

  // Upgrade saved matchups created before stable Legend names were stored.
  // This runs once card data is ready and then autosave persists the repair.
  useEffect(() => {
    if (!ready || !legendsArr.length) return;

    setMatchups((current) => {
      let changed = false;

      const migrated = current.map((matchup) => {
        const resolved = getMatchupLegends(matchup, bgLegend);
        if (!resolved.length) return matchup;

        const legendIds = resolved.map((legend) => legend.id);
        const legendNames = resolved.map((legend) => legend.cleanName || legend.name);
        const oldIds = getMatchupLegendIds(matchup).map(String);
        const oldNames = Array.isArray(matchup?.legendNames)
          ? matchup.legendNames.map(String)
          : matchup?.legendName
            ? [String(matchup.legendName)]
            : [];

        const sameIds =
          oldIds.length === legendIds.length &&
          oldIds.every((id, index) => id === String(legendIds[index]));
        const sameNames =
          oldNames.length === legendNames.length &&
          oldNames.every((name, index) => name === String(legendNames[index]));

        if (sameIds && sameNames) return matchup;

        changed = true;
        return {
          ...matchup,
          legendId: legendIds[0] || null,
          legendIds,
          legendName: legendNames[0] || null,
          legendNames,
        };
      });

      return changed ? migrated : current;
    });
  }, [ready, bgLegend?.id]);

  const saveMatchup = (d) => {
    if (editing === "new") setMatchups((m) => [...m, d]);
    else setMatchups((m) => m.map((x, i) => (i === editing ? d : x)));
    setEditing(null);
  };

  const currentGuideState = useMemo(
    () => ({
      version: 1,
      deckName,
      author,
      deckText,
      matchups,
      tab,
      panel,
      savedAt: new Date().toISOString(),
    }),
    [deckName, author, deckText, matchups, tab, panel]
  );

  const persistLibrary = () => {
    try {
      saveGuideLibrary(libraryRef.current);
    } catch (err) {
      console.error("Could not save guides:", err);
      setSaveStatus("Could not save — browser storage may be full or disabled");
      return;
    }
    setGuideList(guideSummaries(libraryRef.current));
  };

  // Writes the editor into the library. Returns true if the content
  // really changed (as opposed to just opening a guide or switching tabs).
  const captureActiveGuide = () => {
    const lib = libraryRef.current;
    const prev = lib.guides[activeGuideId];
    if (!prev) return false; // guide was just deleted
    const edited = guideContentKey(prev) !== guideContentKey(currentGuideState);
    lib.guides[activeGuideId] = edited ? currentGuideState : { ...currentGuideState, savedAt: prev.savedAt };
    lib.activeId = activeGuideId;
    return edited;
  };

  useEffect(() => {
    const id = window.setTimeout(() => {
      const edited = captureActiveGuide();
      persistLibrary();
      if (edited) {
        setSaveStatus(`Autosaved at ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`);
        scheduleCloudPush(activeGuideId);
      }
    }, 250);

    return () => window.clearTimeout(id);
  }, [currentGuideState, activeGuideId]);

  // ── Cloud sync (Discord sign-in) ────────────────────────────────────────
  const [cloudUser, setCloudUser] = useState(null);
  const [cloudStatus, setCloudStatus] = useState({ kind: "idle", text: "Not synced yet" });
  const pushTimers = useRef({});
  const syncing = useRef(false);
  const lastSync = useRef(0);
  const cloudUserRef = useRef(null);
  cloudUserRef.current = cloudUser;

  const syncedNow = () =>
    setCloudStatus({ kind: "ok", text: `Saved to your account · ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` });
  const syncFailed = (err) => {
    console.error("[cloud]", err);
    setCloudStatus({
      kind: "error",
      text: navigator.onLine ? "Couldn't reach the server — saved in this browser" : "Offline — saved in this browser",
    });
  };

  function scheduleCloudPush(id) {
    if (!cloudUserRef.current) return;
    window.clearTimeout(pushTimers.current[id]);
    pushTimers.current[id] = window.setTimeout(async () => {
      const state = libraryRef.current.guides[id];
      if (!state || !cloudUserRef.current) return;
      setCloudStatus({ kind: "syncing", text: "Saving…" });
      try {
        await upsertGuide(id, state);
        syncedNow();
      } catch (err) {
        syncFailed(err); // the next sync retries: our copy stays newer
      }
    }, 1200);
  }

  const runSync = async () => {
    if (!cloudUserRef.current || syncing.current) return;
    syncing.current = true;
    lastSync.current = Date.now();
    setCloudStatus({ kind: "syncing", text: "Syncing…" });
    try {
      captureActiveGuide();
      const lib = libraryRef.current;
      const { replaced, removed } = await syncLibrary(lib, sanitizeGuideState);

      if (!lib.order.length) {
        const fresh = newGuideId();
        lib.guides[fresh] = blankGuideState(author);
        lib.order = [fresh];
      }
      if (!lib.guides[activeGuideIdRef.current]) {
        lib.activeId = lib.order[0];
        openGuide(lib.activeId, lib.guides[lib.activeId]);
      } else if (replaced.includes(activeGuideIdRef.current)) {
        openGuide(activeGuideIdRef.current, lib.guides[activeGuideIdRef.current]);
      }
      persistLibrary();
      syncedNow();
      if (replaced.length || removed.length) setFlash("Guides updated from your account");
    } catch (err) {
      syncFailed(err);
    } finally {
      syncing.current = false;
    }
  };

  const activeGuideIdRef = useRef(activeGuideId);
  activeGuideIdRef.current = activeGuideId;
  const runSyncRef = useRef(runSync);
  runSyncRef.current = runSync;

  useEffect(() => {
    if (!supabase) return undefined;
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      const user = describeUser(session?.user);
      cloudUserRef.current = user; // so the sync below sees it before re-render
      setCloudUser(user);
      if (event === "SIGNED_IN" || event === "INITIAL_SESSION") window.setTimeout(() => runSyncRef.current(), 0);
    });
    return () => data.subscription.unsubscribe();
  }, []);

  // Pick up changes from other devices when coming back to the tab.
  useEffect(() => {
    if (!cloudEnabled) return undefined;
    const onFocus = () => {
      if (document.visibilityState === "visible" && Date.now() - lastSync.current > 30000) runSyncRef.current();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    window.addEventListener("online", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
      window.removeEventListener("online", onFocus);
    };
  }, []);

  const handleSignIn = async () => {
    try {
      await signInWithDiscord();
    } catch (err) {
      console.error(err);
      setFlash("Discord sign-in failed");
    }
  };

  const handleSignOut = async () => {
    await signOut();
    setCloudUser(null);
    setCloudStatus({ kind: "idle", text: "Not synced yet" });
    setFlash("Signed out — guides stay in this browser too");
  };

  // Short-lived confirmation next to the File menu for explicit actions;
  // the menu footer keeps the latest status (including autosave).
  useEffect(() => {
    if (!flash) return undefined;
    const id = window.setTimeout(() => setFlash(""), 2500);
    return () => window.clearTimeout(id);
  }, [flash]);

  const notify = (message) => {
    setSaveStatus(message);
    setFlash(message);
  };

  const createDeck = () => {
    const hasCards = Object.values(parsed).some((list) => list.length);
    if (hasCards && !window.confirm("Start a new empty deck? This replaces the decklist in this guide (matchups are kept).\n\nTip: use Guide → New guide to keep this deck.")) return;
    setDeckText(EMPTY_DECK_TEXT);
    renameOnLegend.current = true;
    prevLegendRef.current = null;
    setTab("build");
    setPanel("library");
  };

  // From "My decks": a brand-new deck gets its own guide.
  const createDeckInNewGuide = () => {
    addGuide(blankGuideState(author));
    renameOnLegend.current = true;
    prevLegendRef.current = null;
    setTab("build");
    setPanel("library");
  };

  const openFromLibrary = (id) => {
    switchGuide(id);
    setTab("build");
  };

  const duplicateGuideById = (id) => {
    captureActiveGuide();
    const source = libraryRef.current.guides[id];
    if (!source) return;
    addGuide({ ...source, deckName: `${source.deckName || "Deck"} (copy)`, savedAt: new Date().toISOString() });
    setTab("decks");
    setFlash("Deck duplicated");
  };

  const saveNow = async () => {
    captureActiveGuide();
    persistLibrary();
    if (!cloudUserRef.current) {
      setFlash(cloudEnabled ? "Saved in this browser — sign in to save to your account" : "Saved in this browser");
      return;
    }
    setCloudStatus({ kind: "syncing", text: "Saving…" });
    try {
      await upsertGuide(activeGuideId, libraryRef.current.guides[activeGuideId]);
      syncedNow();
      setFlash("Saved to your Discord account");
    } catch (err) {
      syncFailed(err);
      setFlash("Couldn't save online — saved in this browser");
    }
  };

  const applyImportedDeck = (text, message) => {
    const importedLegend = parseDecklist(text).legend[0];
    const legendCardForName = importedLegend ? lookupCard(importedLegend.name, "Legend") : null;
    if (legendCardForName) {
      setDeckName(getLegendTitle(legendCardForName));
      prevLegendRef.current = legendCardForName;
    }
    setDeckText(text);
    setImportMode(null);
    setFlash(message);
  };

  const copyDeckCode = async () => {
    try {
      const { code, missing } = deckCodeFromParsed(parsed);
      await navigator.clipboard.writeText(code);
      setFlash(missing.length ? `Deck code copied — ${missing.length} card${missing.length === 1 ? "" : "s"} not found` : "Deck code copied");
    } catch (err) {
      setFlash(err?.message || "Could not create a deck code");
    }
  };

  // Loads a guide into the editor. Autosave then keeps it in sync.
  const openGuide = (id, state) => {
    setDeckName(state.deckName);
    setAuthor(state.author);
    setDeckText(state.deckText);
    setMatchups(state.matchups);
    setTab(state.tab);
    setPanel(state.panel);
    setEditing(null);
    setMatchupQuery("");
    setMatchupTypeFilter("All");
    setActiveGuideId(id);
  };

  const addGuide = (state) => {
    const lib = libraryRef.current;
    captureActiveGuide(); // keep the one we're leaving
    const id = newGuideId();
    lib.guides[id] = state;
    lib.order.unshift(id);
    lib.activeId = id;
    persistLibrary();
    openGuide(id, state);
    scheduleCloudPush(id);
    return id;
  };

  const switchGuide = (id) => {
    const lib = libraryRef.current;
    if (id === activeGuideId || !lib.guides[id]) return;
    captureActiveGuide();
    lib.activeId = id;
    persistLibrary();
    openGuide(id, lib.guides[id]);
  };

  const createGuide = () => {
    addGuide(blankGuideState(author));
    setImportMode("code");
  };

  const duplicateGuide = () => {
    addGuide({ ...currentGuideState, deckName: `${deckName || "Guide"} (copy)`, savedAt: new Date().toISOString() });
    setFlash("Guide duplicated");
  };

  const deleteGuide = (id) => {
    const lib = libraryRef.current;
    const name = lib.guides[id]?.deckName || "this guide";
    if (!window.confirm(`Delete “${name}”? This can't be undone.`)) return;

    delete lib.guides[id];
    lib.order = lib.order.filter((x) => x !== id);
    lib.deleted = { ...(lib.deleted || {}), [id]: new Date().toISOString() };
    if (cloudUserRef.current) deleteGuideRemote(id).catch(syncFailed);
    if (!lib.order.length) {
      const fresh = newGuideId();
      lib.guides[fresh] = blankGuideState(author);
      lib.order = [fresh];
    }
    if (id === activeGuideId) {
      lib.activeId = lib.order[0];
      openGuide(lib.activeId, lib.guides[lib.activeId]);
    }
    persistLibrary();
    setFlash("Guide deleted");
  };

  const exportState = () => {
    const filename = `${(deckName || "riftbound-guide").replace(/[^a-z0-9-_]/gi, "_").toLowerCase()}-state.json`;
    downloadTextFile(filename, JSON.stringify(currentGuideState, null, 2));
    notify("Exported JSON");
  };

  const importState = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    try {
      const imported = sanitizeGuideState(JSON.parse(await file.text()));
      if (!imported) throw new Error("Invalid guide state file");
      addGuide({ ...imported, savedAt: new Date().toISOString() });
      notify("Guide imported");
    } catch (err) {
      console.error("Failed to import guide state:", err);
      alert("Could not import this guide file.");
    }
  };

  const savePreviewAsPng = async () => {
    const node = previewRef.current;
    if (!node || savingPng) return;

    setSavingPng(true);

    try {
      await waitForPreviewAssets(node);

      const dataUrl = await toPng(node, {
        cacheBust: true,
        includeQueryParams: true,
        pixelRatio: 2,
        backgroundColor: "#0a0a0a",
        imagePlaceholder: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
      });

      const link = document.createElement("a");
      link.download = `${(deckName || "riftbound-guide").replace(/[^a-z0-9-_]/gi, "_").toLowerCase()}.png`;
      link.href = dataUrl;
      link.click();
    } catch (err) {
      console.error("Failed to save PNG:", err);
      alert("Could not save PNG.");
    } finally {
      setSavingPng(false);
    }
  };

  return (
    <div className="app-shell" style={{ minHeight:"100vh",  position: "relative", overflow: "hidden", background: theme.backgroundGradient || theme.bg, backgroundAttachment: "fixed", color:COLOR.text, fontFamily: FONT_FAMILY.body }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500&family=Cinzel:wght@700;900&display=swap');
        *{box-sizing:border-box}
        html,body{margin:0;background:${COLOR.bg}}
        body{
          font-family:${FONT_FAMILY.body};
          -webkit-font-smoothing:antialiased;
          -moz-osx-font-smoothing:grayscale;
          text-rendering:optimizeLegibility;
          font-feature-settings:"cv11","ss01";
        }
        ::selection{background:${theme.glow.replace(/[\d.]+\)$/, "0.45)")}}
        input,select,textarea{color:${COLOR.text}!important;transition:border-color .15s,box-shadow .15s,background .15s}
        input:hover,select:hover,textarea:hover{border-color:${COLOR.borderStrong}!important}
        input:focus,select:focus,textarea:focus{border-color:${theme.borderBright}!important;box-shadow:0 0 0 3px ${theme.glow}!important;background:rgba(255,255,255,0.045)!important}
        input::placeholder,textarea::placeholder{color:${COLOR.placeholder}!important}
        select option{background:${COLOR.menuBg};color:${COLOR.text}}
        button{transition:background .15s,border-color .15s,color .15s,filter .15s,transform .1s}
        button:hover:not(:disabled){filter:brightness(1.12)}
        button:active:not(:disabled){transform:translateY(1px)}
        button:disabled{cursor:not-allowed;opacity:.5}
        .file-menu-item:hover,.file-menu-item:focus-visible{background:${COLOR.surfaceHover}!important;outline:none;filter:none!important}
        button:focus-visible,a:focus-visible{outline:2px solid ${theme.accent};outline-offset:2px}
        ::-webkit-scrollbar{width:10px;height:10px}
        ::-webkit-scrollbar-track{background:transparent}
        ::-webkit-scrollbar-thumb{background:${theme.scrollThumb};border-radius:999px;border:3px solid transparent;background-clip:padding-box}
        ::-webkit-scrollbar-thumb:hover{background:rgba(255,255,255,0.24);background-clip:padding-box;border:3px solid transparent}
        *{scrollbar-width:thin;scrollbar-color:${theme.scrollThumb} transparent}
        @keyframes spin{to{transform:rotate(360deg)}}

        .editor-sidebar{
          position:sticky;
          top:80px;
          align-self:start;
          max-height:calc(100vh - 96px);
          overflow-y:auto;
          padding-right:4px;
        }

        .matchup-table-scroll{
          overflow-x:auto;
        }

        @media(max-width:1180px){
          .build-layout{grid-template-columns:1fr!important}
          .editor-sidebar{
            position:static!important;
            max-height:none!important;
            overflow:visible!important;
            padding-right:0!important;
          }
          .matchup-editor-top{grid-template-columns:1fr!important}
          .matchup-editor-swaps{
            grid-template-columns:1fr!important;
            max-height:none!important;
          }
          .matchup-tools{grid-template-columns:1fr!important}
        }

        @media(max-width:760px){
          .topbar-shell{
            position:relative!important;
            grid-template-columns:1fr!important;
            justify-items:start;
          }
          .topbar-actions{
            justify-content:flex-start!important;
            flex-wrap:wrap!important;
          }
          .matchup-table-head,.matchup-row,.matchup-second-row{
            grid-template-columns:280px 290px 290px!important;
            min-width:860px;
          }
        }

        /* Dedicated PDF / print layout */
        .print-sheet{display:none}

        @page{
          size:A4 portrait;
          margin:6mm;
        }

        @media print{
          html,body,#root{
            margin:0!important;
            padding:0!important;
            background:#fff!important;
          }

          body{
            -webkit-print-color-adjust:exact;
            print-color-adjust:exact;
          }

          .app-shell{
            min-height:0!important;
            height:auto!important;
            overflow:visible!important;
            background:#fff!important;
            color:#111!important;
          }

          .app-shell > :not(.print-sheet){
            display:none!important;
          }

          .print-sheet{
            display:block!important;
            width:100%!important;
            max-width:198mm!important;
            margin:0 auto!important;
            padding:0!important;
            color:#111!important;
            background:#fff!important;
            font-family:Arial,Helvetica,sans-serif!important;
          }

          .print-header{
            margin:0 0 2.6mm;
          }

          .print-hero{
            border:1px solid #d8d8d8;
            border-radius:3mm;
            background:linear-gradient(180deg,#fbfbfb,#f4f4f4);
            padding:2.8mm 3.2mm 2.4mm;
          }

          .print-kicker{
            font-size:7pt;
            font-weight:700;
            text-transform:uppercase;
            letter-spacing:1pt;
            color:#666;
            margin-bottom:0.8mm;
          }

          .print-header h1{
            margin:0;
            color:#111;
            font-size:16pt;
            line-height:1.02;
            letter-spacing:-0.2pt;
          }

          .print-meta{
            display:flex;
            flex-wrap:wrap;
            gap:0.9mm 3mm;
            margin-top:1.5mm;
            font-size:7.1pt;
            line-height:1.25;
            color:#444;
          }

          .print-matchup-list{
            display:grid;
            grid-template-columns:1fr 1fr;
            gap:2.1mm;
            align-items:start;
          }

          .print-matchup-card{
            break-inside:avoid;
            page-break-inside:avoid;
            border:1px solid #dddddd;
            border-radius:3mm;
            padding:2.1mm;
            background:#fff;
            box-shadow:none;
          }

          .print-matchup-head{
            display:flex;
            align-items:flex-start;
            justify-content:space-between;
            gap:2mm;
            margin-bottom:1.6mm;
          }

          .print-matchup-identity{
            display:flex;
            align-items:flex-start;
            gap:1.6mm;
            min-width:0;
            flex:1;
          }

          .print-legend-strip{
            flex-shrink:0;
            padding-top:0.2mm;
            max-width:70px;
          }

          .print-legend-fallback{
            width:18px;
            min-width:18px;
            height:25px;
            border-radius:3px;
            border:1px solid #cfcfcf;
            background:#f5f5f5;
            display:flex;
            align-items:center;
            justify-content:center;
            color:#666;
            font-size:9pt;
            flex-shrink:0;
          }

          .print-matchup-copy{
            min-width:0;
            flex:1;
          }

          .print-opponent{
            font-size:8.5pt;
            font-weight:700;
            color:#111;
            line-height:1.12;
            margin-bottom:0.35mm;
          }

          .print-legends{
            font-size:6.5pt;
            line-height:1.15;
            color:#666;
          }

          .print-type-pill{
            white-space:nowrap;
            border-radius:999px;
            padding:0.8mm 1.7mm;
            font-size:6.3pt;
            font-weight:700;
            text-transform:uppercase;
            letter-spacing:0.25pt;
            line-height:1;
            flex-shrink:0;
          }

          .print-swap-grid{
            display:grid;
            grid-template-columns:1fr 1fr;
            gap:1.8mm;
          }

          .print-second-plan{
            margin-top:1.6mm;
            padding-top:1.4mm;
            border-top:1px dashed #d7d7d7;
          }

          .print-second-label{
            margin-bottom:1mm;
            color:#555;
            font-size:6.3pt;
            font-weight:700;
            letter-spacing:0.45pt;
            text-transform:uppercase;
          }

          .print-card-group{
            border:1px solid #e5e5e5;
            border-radius:2.3mm;
            overflow:hidden;
            background:#fbfbfb;
            min-height:0;
          }

          .print-card-group.is-out{
            border-color:#e6c9c9;
          }

          .print-card-group.is-in{
            border-color:#cfe1cf;
          }

          .print-card-group-title{
            padding:1mm 1.4mm;
            font-size:6.6pt;
            font-weight:700;
            text-transform:uppercase;
            letter-spacing:0.42pt;
            color:#222;
            border-bottom:1px solid #e5e5e5;
          }

          .print-card-group.is-out .print-card-group-title{
            background:#f8ecec;
            border-bottom-color:#e6c9c9;
          }

          .print-card-group.is-in .print-card-group-title{
            background:#edf7ed;
            border-bottom-color:#cfe1cf;
          }

          .print-card-list{
            display:flex;
            flex-wrap:wrap;
            gap:0.8mm;
            padding:1.2mm;
            align-items:flex-start;
          }

          .print-card-list-empty{
            padding:2mm 1.4mm;
            color:#888;
            font-size:6.8pt;
            text-align:center;
          }

          .print-badge{
            display:flex;
            align-items:center;
            gap:1mm;
            border-radius:2mm;
            padding:0.7mm;
            width:100%;
            min-width:0;
          }

          .print-badge.is-out{
            background:#fff5f5;
          }

          .print-badge.is-in{
            background:#f4fbf4;
          }

          .print-badge-copy{
            display:flex;
            flex-direction:column;
            min-width:0;
            gap:0.15mm;
            line-height:1.05;
            flex:1;
          }

          .print-badge-count{
            font-size:6.2pt;
            font-weight:700;
            color:#444;
          }

          .print-badge-name{
            font-size:6.9pt;
            color:#111;
            overflow-wrap:anywhere;
          }

          .print-notes-block{
            margin-top:1.4mm;
            padding-top:1.2mm;
            border-top:1px dashed #cfcfcf;
          }

          .print-notes-label{
            display:block;
            margin-bottom:0.45mm;
            font-size:6pt;
            font-weight:700;
            text-transform:uppercase;
            letter-spacing:0.42pt;
            color:#777;
          }

          .print-notes{
            color:#555;
            font-size:6.5pt;
            line-height:1.22;
            font-style:italic;
          }

          .print-no-matchups{
            border:1px solid #ccc;
            border-radius:3mm;
            padding:8mm;
            text-align:center;
            color:#777;
            font-size:8pt;
            background:#fafafa;
          }

          .print-footer{
            display:flex;
            justify-content:space-between;
            gap:5mm;
            margin-top:2.4mm;
            padding-top:1.8mm;
            border-top:1px solid #d5d5d5;
            color:#777;
            font-size:6.1pt;
          }
        }
      `}</style>

      <PrintSideboardGuide
        deckName={deckName}
        author={author}
        matchups={matchups}
        parsed={parsed}
      />

      <RiftSigil />

      {flash && (
        <div
          role="status"
          style={{
            position: "fixed",
            left: "50%",
            bottom: SPACE.xxl,
            transform: "translateX(-50%)",
            zIndex: 120,
            maxWidth: "calc(100vw - 32px)",
            padding: `${SPACE.md}px ${SPACE.xl}px`,
            borderRadius: RADIUS.pill,
            background: COLOR.menuBg,
            boxShadow: SHADOW.menu,
            fontSize: FONT.sm,
            fontWeight: 500,
            color: COLOR.text,
            pointerEvents: "none",
          }}
        >
          {flash}
        </div>
      )}

      {importMode && (
        <DeckImportDialog
          initialMode={importMode}
          deckText={deckText}
          ready={ready}
          theme={theme}
          onApply={applyImportedDeck}
          onClose={() => setImportMode(null)}
        />
      )}

      {bgLegend?.imageUrl && (
        <img
          src={proxiedImageUrl(bgLegend.imageUrl)}
          alt=""
          style={{
            position: "fixed",
            inset: 0,
            width: "100%",
            height: "100%",
            objectFit: "cover",
            objectPosition: "top center",
            opacity: 0.05,
            filter: "blur(28px) saturate(1.2)",
            transform: "scale(1.15)",
            pointerEvents: "none",
            zIndex: 0,
          }}
        />
      )}

      <header
        className="topbar-shell"
        style={{
          position: "sticky",
          top: 0,
          zIndex: 10,
          background: theme.topbar,
          backdropFilter: "saturate(160%) blur(14px)",
          WebkitBackdropFilter: "saturate(160%) blur(14px)",
          borderBottom: `1px solid ${COLOR.borderSubtle}`,
          padding: `${SPACE.lg}px ${SPACE.xxl}px`,
          display: "grid",
          gridTemplateColumns: "1fr auto 1fr",
          alignItems: "center",
          gap: SPACE.lg,
        }}
      >
        <div
          style={{
            fontFamily: FONT_FAMILY.brand,
            fontWeight: 900,
            fontSize: 26,
            lineHeight: 1,
            letterSpacing: 1,
            whiteSpace: "nowrap",
            background: "linear-gradient(180deg,#fff4d6 0%,#e8c77a 45%,#b8893a 100%)",
            WebkitBackgroundClip: "text",
            backgroundClip: "text",
            color: "transparent",
            filter: "drop-shadow(0 1px 0 rgba(0,0,0,0.6)) drop-shadow(0 0 14px rgba(232,199,122,0.18))",
          }}
        >
          SideRift
        </div>

        <ViewTabs tab={tab} setTab={setTab} theme={theme} />

        <div className="topbar-actions" style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: SPACE.lg }}>
          <input ref={importRef} type="file" accept="application/json" onChange={importState} style={{ display: "none" }} />
          <button
            onClick={saveNow}
            title={cloudUser ? "Save this deck to your Discord account now" : "Save this deck in this browser"}
            style={{ ...BS, display: "flex", alignItems: "center", gap: SPACE.sm, padding: `${SPACE.sm}px ${SPACE.lg}px`, background: COLOR.surface, border: `1px solid ${COLOR.borderSubtle}` }}
          >
            <Icon name="save" size={14} />
            {cloudStatus.kind === "syncing" && cloudUser ? "Saving…" : "Save"}
          </button>
          {cloudEnabled && (
            <AccountMenu user={cloudUser} status={cloudStatus} onSignIn={handleSignIn} onSignOut={handleSignOut} onSyncNow={runSync} />
          )}
          <GuidesMenu
            signedIn={Boolean(cloudUser)}
            guides={guideList}
            activeId={activeGuideId}
            onSwitch={switchGuide}
            onNew={createGuide}
            onDuplicate={duplicateGuide}
            onDelete={deleteGuide}
            theme={theme}
          />
          <FileMenu
            theme={theme}
            status={saveStatus}
            onExport={exportState}
            onImport={() => importRef.current?.click()}
          />
        </div>
      </header>

      {error && (
        <div
          role="alert"
          style={{
            position: "relative",
            zIndex: 1,
            display: "flex",
            alignItems: "center",
            gap: SPACE.md,
            background: "rgba(220,60,60,0.15)",
            borderBottom: `1px solid rgba(231,76,60,0.35)`,
            padding: `${SPACE.sm}px ${SPACE.xxl}px`,
            fontSize: FONT.md,
            color: COLOR.dangerText,
          }}
        >
          <strong>⚠ Card data could not load.</strong>
          <span style={{ fontFamily: FONT_FAMILY.mono }}>
            Check your internet connection and refresh the page.
          </span>
        </div>
      )}

      <div style={{ maxWidth: 1600, margin: "0 auto", padding: `${SPACE.xl}px ${SPACE.xl}px`, position: "relative", zIndex: 1 }}>
        {tab === "decks" && (
          <MyDecksPage
            guides={guideList}
            activeId={activeGuideId}
            ready={ready}
            signedIn={Boolean(cloudUser)}
            onOpen={openFromLibrary}
            onCreate={createDeckInNewGuide}
            onDuplicate={duplicateGuideById}
            onDelete={deleteGuide}
            onSignIn={handleSignIn}
            theme={theme}
          />
        )}

        {tab === "build" && (
          <div className="build-layout" style={{ display: "grid", gridTemplateColumns: "320px minmax(0,1fr)", gap: SPACE.xxl }}>
            <div className="editor-sidebar" style={{ display: "flex", flexDirection: "column", gap: SPACE.lg }}>
              <Box title="Guide Info" theme={theme}>
                <div style={{ marginBottom: SPACE.md }}>
                  <label style={LS}>Deck Name</label>
                  <input
                    value={deckName}
                    onChange={(e) => setDeckName(e.target.value)}
                    placeholder="e.g. Classic Draven"
                    style={{ ...IS, borderColor: theme.border }}
                  />
                </div>
                <div>
                  <label style={LS}>Author</label>
                  <input
                    value={author}
                    onChange={(e) => setAuthor(e.target.value)}
                    placeholder="e.g. Nick's Deck"
                    style={{ ...IS, borderColor: theme.border }}
                  />
                </div>
              </Box>

              <Box title="Decklist" theme={theme}>
                <DeckSummary
                  parsed={parsed}
                  ready={ready}
                  theme={theme}
                  onCreate={createDeck}
                  onImport={() => setImportMode("code")}
                  onEditText={() => setImportMode("text")}
                  onCopyCode={copyDeckCode}
                />
              </Box>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: SPACE.lg }}>
              <div role="tablist" aria-label="Panel" style={{ display: "flex", gap: SPACE.xs, padding: SPACE.xs, borderRadius: RADIUS.lg, background: "rgba(255,255,255,0.03)", border: `1px solid ${COLOR.borderSubtle}` }}>
                {[
                  ["deck", "Deck Preview"],
                  ["library", "Card Library"],
                  ["matchups", "Sideboard Matchups"],
                ].map(([k, lbl]) => (
                  <button
                    key={k}
                    role="tab"
                    aria-selected={panel === k}
                    onClick={() => setPanel(k)}
                    style={{
                      ...BS,
                      fontSize: FONT.md,
                      flex: 1,
                      padding: `${SPACE.md}px ${SPACE.xl}px`,
                      background: panel === k ? "rgba(255,255,255,0.09)" : "transparent",
                      boxShadow: panel === k ? "0 1px 2px rgba(0,0,0,0.4), inset 0 1px 0 rgba(255,255,255,0.06)" : "none",
                      color: panel === k ? COLOR.text : COLOR.textMuted,
                    }}
                  >
                    {lbl}
                  </button>
                ))}
              </div>

              {panel === "deck" && <DeckPreview parsed={parsed} theme={theme} />}

              {panel === "library" && (
                <Box theme={theme}>
                  <CardLibrary deckText={deckText} setDeckText={setDeckText} parsed={parsed} legend={bgLegend} ready={ready} theme={theme} />
                </Box>
              )}

              {panel === "matchups" && (
                <div>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: SPACE.xl,
                      marginBottom: SPACE.lg,
                      padding: `${SPACE.xs}px ${SPACE.xs}px`,
                    }}
                  >
                    <div>
                      <h2 style={{ margin: 0, fontSize: FONT.xl, fontWeight: 700, letterSpacing: -0.2, color: COLOR.text }}>Sideboard matchups</h2>
                      <div style={{ marginTop: SPACE.xs, fontSize: FONT.sm, color: COLOR.textSubtle, fontFamily: FONT_FAMILY.body }}>
                        Plan every swap before the match starts · {filteredMatchups.length === matchups.length ? matchups.length : `${filteredMatchups.length} of ${matchups.length}`} matchup{matchups.length === 1 ? "" : "s"}
                      </div>
                    </div>
                    {editing === null && (
                      <button
                        onClick={() => setEditing("new")}
                        style={{ ...BS, padding: `${SPACE.md}px ${SPACE.xl}px`, background: theme.gradient, boxShadow: `inset 0 1px 0 rgba(255,255,255,0.18), 0 4px 14px ${theme.glow}` }}
                      >
                        + Add matchup
                      </button>
                    )}
                  </div>

                  {matchups.length > 0 && (
                    <div
                      className="matchup-tools"
                      style={{
                        display: "grid",
                        gridTemplateColumns: "minmax(240px,1fr) auto",
                        gap: SPACE.md,
                        alignItems: "center",
                        marginBottom: SPACE.lg,
                      }}
                    >
                      <input
                        value={matchupQuery}
                        onChange={(event) => setMatchupQuery(event.target.value)}
                        placeholder="Search deck, Legend, notes or card..."
                        aria-label="Search matchups"
                        style={{
                          ...IS,
                          borderColor: theme.border,
                          background: "rgba(255,255,255,0.035)",
                          padding: `${SPACE.md}px ${SPACE.lg}px`,
                        }}
                      />
                      <div style={{ display: "flex", gap: SPACE.sm, flexWrap: "wrap", justifyContent: "flex-end" }}>
                        {["All", ...MATCHUP_TYPES].map((filterType) => {
                          const active = matchupTypeFilter === filterType;
                          const count = filterType === "All" ? matchups.length : matchupCounts[filterType] || 0;
                          const color = filterType === "All" ? theme.accent : MATCHUP_COLOR[filterType];

                          return (
                            <button
                              key={filterType}
                              onClick={() => setMatchupTypeFilter(filterType)}
                              aria-pressed={active}
                              style={{
                                ...BS,
                                padding: `${SPACE.sm}px ${SPACE.md}px`,
                                fontSize: FONT.xs,
                                color: active ? COLOR.text : color,
                                background: active ? `${color}25` : "rgba(255,255,255,0.025)",
                                border: `1px solid ${active ? color : COLOR.borderSubtle}`,
                              }}
                            >
                              {filterType.replace(" Matchup", "")} · {count}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {(editing === "new" || typeof editing === "number") && (
                    <MatchupEditor
                      mainDeck={parsed.mainDeck}
                      sideboard={parsed.sideboard}
                      onSave={saveMatchup}
                      onCancel={() => setEditing(null)}
                      initial={typeof editing === "number" ? matchups[editing] : null}
                      currentDeckLegend={bgLegend}
                      theme={theme}
                    />
                  )}

                  {matchups.length === 0 && editing === null ? (
                    <div
                      style={{
                        background: "rgba(255,255,255,0.012)",
                        border: `1px dashed ${theme.border}`,
                        borderRadius: RADIUS.lg,
                        padding: 40,
                        textAlign: "center",
                        color: COLOR.textFaint,
                      }}
                    >
                      <div style={{ fontSize: FONT.xxl, marginBottom: SPACE.md }}>⚔️</div>
                      <div style={{ fontFamily: FONT_FAMILY.display, fontSize: FONT.md, letterSpacing: 0.5 }}>
                        Add your first matchup to get started
                      </div>
                    </div>
                  ) : matchups.length > 0 ? (
                    <div
                      className="matchup-table-scroll"
                      style={{
                        background: COLOR.panel,
                        border: `1px solid ${COLOR.borderSubtle}`,
                        borderRadius: RADIUS.lg,
                        overflowX: "auto",
                        overflowY: "hidden",
                      }}
                    >
                      <MatchupTableHeader theme={theme} />

                      {filteredMatchups.map(({ matchup: m, index: i }) => (
                        <MatchupRow
                          key={i}
                          m={m}
                          idx={i}
                          theme={theme}
                          currentDeckLegend={bgLegend}
                          onEdit={setEditing}
                          onDelete={(idx) => setMatchups((ms) => ms.filter((_, j) => j !== idx))}
                        />
                      ))}
                      {filteredMatchups.length === 0 && (
                        <div style={{ padding: `34px ${SPACE.xl}px`, textAlign: "center", color: COLOR.textSubtle, fontSize: FONT.md, letterSpacing: 0.4 }}>
                          No matchups match these filters.
                          <button
                            onClick={() => {
                              setMatchupQuery("");
                              setMatchupTypeFilter("All");
                            }}
                            style={{ ...BS, marginLeft: 10, padding: `${SPACE.sm}px ${SPACE.md}px`, color: theme.accent, background: theme.glow, border: `1px solid ${theme.border}` }}
                          >
                            Clear filters
                          </button>
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          </div>
        )}

        {tab === "preview" && (
          <div>
            <div
              style={{
                display: "flex",
                gap: SPACE.md,
                alignItems: "center",
                marginBottom: SPACE.xl,
                flexWrap: "wrap",
                padding: `${SPACE.md}px ${SPACE.md}px ${SPACE.md}px ${SPACE.xl}px`,
                borderRadius: RADIUS.lg,
                background: COLOR.panel,
                border: `1px solid ${COLOR.borderSubtle}`,
              }}
            >
              <div style={{ marginRight: "auto" }}>
                <div style={{ fontSize: FONT.base, fontWeight: 600, color: COLOR.text }}>Export guide</div>
                <div style={{ fontSize: FONT.sm, color: COLOR.textSubtle, marginTop: 2 }}>Share it as an image, or print a clean A4 sheet.</div>
              </div>

              <button
                onClick={() => window.print()}
                style={{
                  ...BS,
                  background: COLOR.surface,
                  border: `1px solid ${COLOR.borderStrong}`,
                  color: COLOR.text,
                  padding: `${SPACE.md}px ${SPACE.xl}px`,
                }}
                title="Print a clean A4 sideboard-only guide or save it as PDF"
              >
                Print / Save PDF
              </button>

              <button
                onClick={savePreviewAsPng}
                disabled={savingPng}
                style={{
                  ...BS,
                  background: theme.gradient,
                  opacity: savingPng ? 0.65 : 1,
                  cursor: savingPng ? "wait" : "pointer",
                  padding: `${SPACE.md}px ${SPACE.xl}px`,
                  boxShadow: `inset 0 1px 0 rgba(255,255,255,0.18), 0 4px 14px ${theme.glow}`,
                }}
              >
                {savingPng ? "Rendering PNG..." : "Save as PNG"}
              </button>
            </div>

            <div style={{ overflowX: "auto", padding: `${SPACE.sm}px 0 28px`, display: "flex", justifyContent: "center" }}>
              <div ref={previewRef} style={{ width: "fit-content" }}>
                <GuidePreview
                  deckName={deckName}
                  author={author}
                  matchups={matchups}
                  parsed={parsed}
                  theme={theme}
                />
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
