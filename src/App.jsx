import { useState, useEffect, useMemo, useRef } from "react";
import { toPng } from "html-to-image";

const PROXY_BASE = "http://localhost:3001";

// ── CONSTANTS ──────────────────────────────────────────────────────────────
const MATCHUP_TYPES = ["Good Matchup", "Even Matchup", "Tough Matchup"];
const MATCHUP_COLOR = {
  "Good Matchup": "#6effa8",
  "Even Matchup": "#ffd97b",
  "Tough Matchup": "#ff7b7b",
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

function deriveTheme(runes) {
  if (!runes || runes.length === 0) {
    return {
      primary: "#c0392b",
      secondary: "#8b0000",
      accent: "#ff8060",
      bg: "#070000",
      bgCard: "#0e0202",
      bgPanel: "rgba(14,3,3,0.88)",
      border: "rgba(192,57,43,0.28)",
      borderBright: "rgba(255,100,60,0.45)",
      glow: "rgba(180,30,0,0.12)",
      gradient: "linear-gradient(135deg,#8b0000,#c0392b)",
      topbar: "linear-gradient(90deg,#070000,#120303,#070000)",
      backgroundGradient: "linear-gradient(135deg,#070000,#120303,#070000)",
      scrollThumb: "#280000",
    };
  }

  const expandedDomains = runes.flatMap((r) => {
    const domain = r.name.replace(/\s*rune\s*/i, "").trim();
    return Array(Math.max(1, r.count)).fill(domain);
  });

  const uniqueDomains = [...new Set(expandedDomains)];
  const firstDomain = uniqueDomains[0] || "Colorless";
  const secondDomain = uniqueDomains[1] || firstDomain;

  const first = DOMAIN_RAW[firstDomain] || DOMAIN_RAW.Colorless;
  const second = DOMAIN_RAW[secondDomain] || DOMAIN_RAW.Colorless;

  const toHex = (r, g, b) =>
    `#${[r, g, b]
      .map((v) => Math.round(v).toString(16).padStart(2, "0"))
      .join("")}`;

  const primary = toHex(first.r, first.g, first.b);
  const secondary = toHex(second.r, second.g, second.b);

  const dark1 = toHex(first.dark.r, first.dark.g, first.dark.b);
  const dark2 = toHex(second.dark.r, second.dark.g, second.dark.b);

  const accent = toHex(
    Math.min(255, (first.r + second.r) / 2 * 1.25),
    Math.min(255, (first.g + second.g) / 2 * 1.25),
    Math.min(255, (first.b + second.b) / 2 * 1.25)
  );

  const border = `rgba(${Math.round((first.r + second.r) / 2)},${Math.round((first.g + second.g) / 2)},${Math.round(
    (first.b + second.b) / 2
  )},0.28)`;

  const borderBright = `rgba(${Math.round((first.r + second.r) / 2)},${Math.round((first.g + second.g) / 2)},${Math.round(
    (first.b + second.b) / 2
  )},0.5)`;

  const glow = `rgba(${Math.round((first.r + second.r) / 2)},${Math.round((first.g + second.g) / 2)},${Math.round(
    (first.b + second.b) / 2
  )},0.13)`;

  return {
    primary,
    secondary,
    accent,
    bg: dark1,
    bgCard: dark2,
    bgPanel: `linear-gradient(145deg, rgba(${first.dark.r},${first.dark.g},${first.dark.b},0.9), rgba(${second.dark.r},${second.dark.g},${second.dark.b},0.9))`,
    border,
    borderBright,
    glow,
    gradient: `linear-gradient(135deg, ${primary}, ${secondary})`,
    topbar: `linear-gradient(90deg, ${dark1}, ${dark2}, ${dark1})`,
    backgroundGradient: `linear-gradient(135deg, ${dark1}, ${dark2})`,
    scrollThumb: primary,
  };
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

async function loadCards() {
  if (cardMap) return;
  if (loadPromise) return loadPromise;

  loadPromise = Promise.all([
    fetch(`${PROXY_BASE}/api/cards`).then((r) => r.json()),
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
          (c) => !c.isVariant && !c.isAltArt && !c.isSigned
        ) ||
        legendCandidates.find((c) => !c.isVariant) ||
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
  const [error, setError] = useState(null);

  useEffect(() => {
    if (cardMap) {
      setReady(true);
      return;
    }
    loadCards()
      .then(() => setReady(true))
      .catch((e) => setError(String(e)));
  }, []);

  return { ready, error, cardCount: cardMap?.size || 0, legendCount: legendsArr.length };
}

// ── CARD UI PRIMITIVES ─────────────────────────────────────────────────────
function Thumb({
  name,
  wantedType = null,
  w = 38,
  h = 53,
  radius = 4,
  border = "1px solid rgba(255,120,60,0.3)",
}) {
  const [fail, setFail] = useState(false);
  const card = lookupCard(name, wantedType);

  useEffect(() => setFail(false), [name, card?.imageUrl]);

  return (
    <div
      style={{
        width: w,
        height: h,
        borderRadius: radius,
        overflow: "hidden",
        flexShrink: 0,
        border,
        background: "#120404",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {card?.imageUrl && !fail ? (
        <img
          src={`${PROXY_BASE}/api/image?url=${encodeURIComponent(card.imageUrl)}`}
          alt={name}
          onError={() => setFail(true)}
          style={{ width: "100%", height: "100%", objectFit: "cover", objectPosition: "top center" }}
        />
      ) : (
        <span
          style={{
            fontSize: Math.max(7, w * 0.28),
            color: "#ff6030",
            fontFamily: "'Cinzel',serif",
            fontWeight: 900,
          }}
        >
          {(name || "?").charAt(0).toUpperCase()}
        </span>
      )}
    </div>
  );
}

function FullCard({ name, wantedType = null, w = 120, h = 168 }) {
  const [fail, setFail] = useState(false);
  const card = lookupCard(name, wantedType);

  useEffect(() => setFail(false), [name, card?.imageUrl]);

  return (
    <div
      style={{
        width: w,
        height: h,
        borderRadius: 8,
        overflow: "hidden",
        border: "2px solid rgba(255,160,60,0.45)",
        background: "#120404",
        boxShadow: "0 8px 28px rgba(0,0,0,0.65)",
        flexShrink: 0,
      }}
    >
      {card?.imageUrl && !fail ? (
        <img
          src={`${PROXY_BASE}/api/image?url=${encodeURIComponent(card.imageUrl)}`}
          alt={name}
          onError={() => setFail(true)}
          style={{ width: "100%", height: "100%", objectFit: "cover", objectPosition: "top center" }}
        />
      ) : (
        <div
          style={{
            width: "100%",
            height: "100%",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: Math.round(w * 0.25),
            color: "#ff6030",
            fontFamily: "'Cinzel',serif",
            fontWeight: 900,
          }}
        >
          {(name || "?").charAt(0)}
        </div>
      )}
    </div>
  );
}

function BfCard({ name, note }) {
  const [fail, setFail] = useState(false);
  const card = lookupCard(name);

  useEffect(() => setFail(false), [name, card?.imageUrl]);

  return (
    <div
      style={{
        position: "relative",
        borderRadius: 8,
        overflow: "hidden",
        border: "1.5px solid rgba(255,160,60,0.3)",
        height: 84,
        width: 230,
        background: "#0a0505",
      }}
    >
      {card?.imageUrl && !fail && (
        <img
          src={`${PROXY_BASE}/api/image?url=${encodeURIComponent(card.imageUrl)}`}
          alt={name}
          onError={() => setFail(true)}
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
          padding: "9px 13px",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
        }}
      >
        <div
          style={{
            fontWeight: 900,
            color: "#fff",
            fontSize: 12,
            fontFamily: "'Cinzel',serif",
            textShadow: "0 1px 4px rgba(0,0,0,0.9)",
          }}
        >
          {name || "Battlefield"}
        </div>
        {note && (
          <div
            style={{
              fontSize: 9.5,
              color: "#d4b080",
              fontFamily: "'Cinzel',serif",
              textShadow: "0 1px 4px rgba(0,0,0,0.9)",
            }}
          >
            {note}
          </div>
        )}
      </div>
    </div>
  );
}

function Badge({ name, count, isOut }) {
  const [fail, setFail] = useState(false);
  const card = lookupCard(name);

  useEffect(() => setFail(false), [name, card?.imageUrl]);

  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        background: isOut ? "rgba(220,60,60,0.14)" : "rgba(60,200,120,0.14)",
        border: `1px solid ${isOut ? "#c0392b40" : "#27ae6040"}`,
        borderRadius: 7,
        padding: "3px 9px 3px 4px",
        color: isOut ? "#ff8888" : "#7affa8",
        fontSize: 11,
        fontFamily: "'Cinzel',serif",
        whiteSpace: "nowrap",
        boxShadow: "inset 0 1px 0 rgba(255,255,255,0.035)",
      }}
    >
      {card?.imageUrl && !fail ? (
        <img
          src={`${PROXY_BASE}/api/image?url=${encodeURIComponent(card.imageUrl)}`}
          alt={name}
          onError={() => setFail(true)}
          style={{ width: 22, height: 31, objectFit: "cover", objectPosition: "top", borderRadius: 3, flexShrink: 0 }}
        />
      ) : (
        <span
          style={{
            width: 22,
            height: 22,
            borderRadius: 3,
            background: "rgba(255,80,30,0.1)",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: 9,
            color: "#ff8060",
            fontWeight: 900,
          }}
        >
          {(name || "?").charAt(0)}
        </span>
      )}
      <span style={{ fontWeight: 900, fontSize: 10.5 }}>{count}×</span>
      {(name || "").split(",")[0]}
    </span>
  );
}

function RunePip({ domain }) {
  const c = DOMAIN_COLORS[domain] || DOMAIN_COLORS.Colorless;
  return (
    <div
      style={{
        width: 16,
        height: 16,
        borderRadius: "50%",
        background: c.bg,
        border: `1.5px solid ${c.border}`,
        boxShadow: `0 0 5px ${c.border}44`,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <div style={{ width: 7, height: 7, borderRadius: "50%", background: c.border, opacity: 0.95 }} />
    </div>
  );
}

function RuneRow({ name, count }) {
  const domain = name.replace(/\s*rune\s*/i, "").trim();
  const c = DOMAIN_COLORS[domain] || DOMAIN_COLORS.Colorless;

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "2px 0" }}>
      <div style={{ display: "flex", gap: 3, flexWrap: "wrap" }}>
        {Array(Math.min(count, 12))
          .fill(0)
          .map((_, i) => (
            <RunePip key={i} domain={domain} />
          ))}
      </div>
      <span style={{ fontSize: 10.5, color: c.text, fontFamily: "'Cinzel',serif", fontWeight: 700 }}>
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
  const [fail, setFail] = useState(false);
  const title = getLegendFullName(legend);

  useEffect(() => setFail(false), [legend?.id, legend?.imageUrl]);

  return (
    <div
      style={{
        width: w,
        height: h,
        borderRadius: 4,
        overflow: "hidden",
        flexShrink: 0,
        border: `1px solid ${MATCHUP_COLOR[matchupType] || "rgba(255,255,255,0.22)"}66`,
        background: "#1a0808",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
      title={title}
    >
      {legend?.imageUrl && !fail ? (
        <img
          src={`${PROXY_BASE}/api/image?url=${encodeURIComponent(legend.imageUrl)}`}
          alt={title}
          onError={() => setFail(true)}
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
            fontSize: Math.max(10, Math.round(w * 0.4)),
            color: MATCHUP_COLOR[matchupType] || "#ff9060",
            fontWeight: 900,
            fontFamily: "'Cinzel',serif",
          }}
        >
          {(title || fallback || "?").charAt(0)}
        </div>
      )}
    </div>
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
        gap: 3,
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
          gap: 10,
          cursor: "pointer",
          background: "rgba(255,255,255,0.045)",
          border: `1px solid ${open ? "rgba(255,120,60,0.55)" : "rgba(255,255,255,0.09)"}`,
          borderRadius: 7,
          padding: "6px 10px",
          userSelect: "none",
          transition: "border-color 0.15s",
        }}
      >
        {selected.length > 0 ? (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: 3, flexShrink: 0 }}>
              {selected.slice(0, 3).map((leg) => (
                <div
                  key={leg.id}
                  style={{
                    width: multiple ? 24 : 28,
                    height: multiple ? 34 : 39,
                    borderRadius: 3,
                    overflow: "hidden",
                    flexShrink: 0,
                    border: "1px solid rgba(255,120,60,0.35)",
                    background: "#1a0808",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {leg.imageUrl ? (
                    <img
                      src={`${PROXY_BASE}/api/image?url=${encodeURIComponent(leg.imageUrl)}`}
                      alt={leg.name}
                      style={{ width: "100%", height: "100%", objectFit: "cover", objectPosition: "top" }}
                    />
                  ) : (
                    <span style={{ fontSize: 10, color: "#ff6030", fontWeight: 900 }}>{leg.name.charAt(0)}</span>
                  )}
                </div>
              ))}
              {selected.length > 3 && (
                <span style={{ color: "#ff9060", fontSize: 10, fontFamily: "'Cinzel',serif", fontWeight: 900 }}>
                  +{selected.length - 3}
                </span>
              )}
            </div>

            <div style={{ flex: 1, minWidth: 0 }}>
              <div
                style={{
                  fontSize: 12,
                  color: "#fff",
                  fontFamily: "'Cinzel',serif",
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
                  fontSize: 9,
                  color: "#888",
                  fontFamily: "'Cinzel',serif",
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
          <span style={{ flex: 1, fontSize: 12, color: "#444", fontFamily: "'Cinzel',serif" }}>{placeholder}</span>
        )}
        <span style={{ color: "#555", fontSize: 9, flexShrink: 0 }}>{open ? "▲" : "▼"}</span>
      </div>

      {open && (
        <div
          style={{
            position: "absolute",
            top: "calc(100% + 5px)",
            left: 0,
            right: 0,
            zIndex: 1000,
            background: "#0d0202",
            border: "1px solid rgba(255,120,60,0.28)",
            borderRadius: 8,
            boxShadow: "0 12px 40px rgba(0,0,0,0.85)",
            display: "flex",
            flexDirection: "column",
            maxHeight: 320,
            overflow: "hidden",
          }}
        >
          <div style={{ padding: "8px 10px", borderBottom: "1px solid rgba(255,255,255,0.055)" }}>
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search legends..."
              autoFocus
              onClick={(e) => e.stopPropagation()}
              style={{ ...IS, padding: "5px 9px", fontSize: 11 }}
            />
            {multiple && (
              <div style={{ fontSize: 8.5, color: "#777", fontFamily: "'Cinzel',serif", marginTop: 6, lineHeight: 1.35 }}>
                Click multiple legends to add them to this one matchup entry. Click a selected legend again to remove it.
              </div>
            )}
          </div>

          <div style={{ overflowY: "auto", flex: 1 }}>
            <div
              onClick={clearSelection}
              style={{
                padding: "7px 12px",
                cursor: "pointer",
                fontSize: 11,
                color: "#555",
                fontFamily: "'Cinzel',serif",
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
                  fontSize: 11,
                  color: "#444",
                  fontFamily: "'Cinzel',serif",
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
                    gap: 10,
                    padding: "7px 12px",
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
                      borderRadius: 3,
                      overflow: "hidden",
                      flexShrink: 0,
                      border: "1px solid rgba(255,120,60,0.22)",
                      background: "#1a0808",
                    }}
                  >
                    {leg.imageUrl ? (
                      <img
                        src={`${PROXY_BASE}/api/image?url=${encodeURIComponent(leg.imageUrl)}`}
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
                          fontSize: 13,
                          color: "#ff6030",
                          fontWeight: 900,
                          fontFamily: "'Cinzel',serif",
                        }}
                      >
                        {leg.name.charAt(0)}
                      </div>
                    )}
                  </div>

                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        fontSize: 11.5,
                        color: "#fff",
                        fontFamily: "'Cinzel',serif",
                        fontWeight: 700,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {getLegendTitle(leg)}
                    </div>
                    {getLegendSubtitle(leg) && getLegendSubtitle(leg) !== getLegendTitle(leg) && (
                      <div style={{ fontSize: 8.5, color: "#666", fontFamily: "'Cinzel',serif" }}>
                        {getLegendSubtitle(leg)}
                      </div>
                    )}
                    <div style={{ fontSize: 8.5, color: "#888", fontFamily: "'Cinzel',serif", marginTop: 1 }}>
                      {leg.domain?.join(" · ") || ""}
                      {leg.rarity && <span style={{ marginLeft: 6, opacity: 0.6 }}>{leg.rarity}</span>}
                    </div>
                  </div>

                  {isSel && <span style={{ color: "#ff9060", fontSize: 13, flexShrink: 0 }}>✓</span>}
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
  const activeCol = isOut ? "#ff8888" : "#7affa8";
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
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
        <div
          style={{
            fontSize: 9.5,
            color: activeCol,
            fontFamily: "'Cinzel',serif",
            textTransform: "uppercase",
            letterSpacing: 2,
            fontWeight: 700,
          }}
        >
          {label}
        </div>
        <div style={{ fontSize: 8.5, color: "#555", fontFamily: "'Cinzel',serif" }}>
          {selected.reduce((s, c) => s + c.count, 0)} / {cards.length} selected
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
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
                gap: 8,
                position: "relative",
                overflow: "hidden",
                background: selCount > 0 ? activeBg : "rgba(255,255,255,0.022)",
                border: `1px solid ${selCount > 0 ? activeBord : "rgba(255,255,255,0.055)"}`,
                borderRadius: 7,
                padding: "4px 8px",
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

              <Thumb name={card} w={26} h={36} />
              <span
                style={{
                  flex: 1,
                  fontFamily: "'Cinzel',serif",
                  fontSize: 10,
                  color: selCount > 0 ? "#fff" : "#666",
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
                  fontSize: 9,
                  color: "#888",
                  fontFamily: "'Cinzel',serif",
                  background: "rgba(255,255,255,0.05)",
                  border: "1px solid rgba(255,255,255,0.08)",
                  borderRadius: 4,
                  padding: "1px 5px",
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
                    fontSize: 10,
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

              <div style={{ display: "flex", gap: 2, position: "relative" }}>
                <button onClick={() => toggle(card, "down")} style={{ ...MINIBTN, color: "#ff7b7b" }}>
                  −
                </button>
                <button
                  onClick={() => toggle(card, "up")}
                  style={{
                    ...MINIBTN,
                    color: "#6effa8",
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
          <div style={{ fontSize: 10, color: "#444", fontStyle: "italic", padding: "4px 0", fontFamily: "'Cinzel',serif" }}>
            No cards in this section
          </div>
        )}
      </div>
    </div>
  );
}

const MINIBTN = {
  background: "rgba(255,255,255,0.04)",
  border: "1px solid rgba(255,255,255,0.08)",
  borderRadius: 4,
  cursor: "pointer",
  width: 20,
  height: 20,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  fontSize: 14,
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
        background: T.bgPanel || "rgba(15,3,3,0.97)",
        border: `1px solid ${T.borderBright || "rgba(255,120,60,0.28)"}`,
        borderRadius: 15,
        padding: 22,
        marginBottom: 20,
        boxShadow: "0 18px 50px rgba(0,0,0,0.25), inset 0 1px 0 rgba(255,255,255,0.035)",
      }}
    >
      <div style={{ fontSize: 14, color: "#fff", fontWeight: 900, letterSpacing: 1.4, marginBottom: 17 }}>
        {initial ? "Edit Matchup Plan" : "New Matchup Plan"}
      </div>
      <div className="matchup-editor-top" style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) 300px", gap: 22, marginBottom: 20 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 13 }}>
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
            <div style={{ fontSize: 8.5, color: "#777", fontFamily: "'Cinzel',serif", marginTop: 4, lineHeight: 1.4 }}>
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
                fontFamily: "'Crimson Text',serif",
                lineHeight: 1.65,
                fontSize: 11,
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
            gap: 8,
            background: "rgba(0,0,0,0.22)",
            borderRadius: 12,
            border: `1px solid ${T.borderBright || "rgba(255,255,255,0.08)"}`,
            padding: 16,
            boxShadow: "inset 0 1px 18px rgba(0,0,0,0.3)",
          }}
        >
          {selectedLegends.length > 0 ? (
            <>
              <div style={{ display: "flex", justifyContent: "center", gap: 6, flexWrap: "wrap" }}>
                {selectedLegends.slice(0, 4).map((leg) => (
                  <FullCard
                    key={leg.id}
                    name={leg.name}
                    wantedType="Legend"
                    w={selectedLegends.length === 1 ? 132 : 84}
                    h={selectedLegends.length === 1 ? 185 : 118}
                  />
                ))}
              </div>
              <div style={{ textAlign: "center" }}>
                <div style={{ fontSize: 13, color: "#fff", fontFamily: "'Cinzel',serif", fontWeight: 900 }}>
                  {selectedLegends.length === 1 ? getLegendTitle(selectedLegends[0]) : `${selectedLegends.length} Legends`}
                </div>
                <div style={{ fontSize: 9.5, color: "#999", fontFamily: "'Cinzel',serif", marginTop: 3, lineHeight: 1.4 }}>
                  {selectedLegends.length === 1
                    ? getLegendSubtitle(selectedLegends[0])
                    : selectedLegends.map(getLegendFullName).join(" / ")}
                </div>
                {selectedLegends.length > 4 && (
                  <div style={{ fontSize: 8.5, color: T.accent || "#666", fontFamily: "'Cinzel',serif", marginTop: 2 }}>
                    +{selectedLegends.length - 4} more
                  </div>
                )}
              </div>
            </>
          ) : (
            <div style={{ textAlign: "center", color: "#2a2a2a" }}>
              <div style={{ fontSize: 36, marginBottom: 8 }}>🃏</div>
              <div style={{ fontSize: 10, fontFamily: "'Cinzel',serif", lineHeight: 1.5 }}>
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
          gap: 10,
          marginBottom: 9,
          padding: "0 2px",
        }}
      >
        <span style={{ fontSize: 9.5, color: "#bbb", letterSpacing: 1.4, textTransform: "uppercase", fontWeight: 700 }}>
          Going first / default plan
        </span>
        <span style={{ fontSize: 8.5, color: "#555", fontFamily: "'Crimson Text',serif" }}>
          Used unless a second plan is added below
        </span>
      </div>

      <div className="matchup-editor-swaps" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, marginBottom: 18, maxHeight: 470, overflowY: "auto" }}>
        <div style={{ padding: 12, borderRadius: 10, background: "rgba(220,60,60,0.045)", border: "1px solid rgba(220,60,60,0.13)" }}>
          <div
            style={{
              fontSize: 9.5,
              color: "#ff8888",
              marginBottom: 8,
              fontFamily: "'Cinzel',serif",
              textTransform: "uppercase",
              letterSpacing: 1.5,
            }}
          >
            Take OUT (from Main Deck)
          </div>
          <CardSelector cards={expandCards(mainDeck)} label="OUT" selected={out} onChange={setOut} theme={T} />
        </div>
        <div>
          <div
            style={{
              fontSize: 9.5,
              color: "#7affa8",
              marginBottom: 8,
              fontFamily: "'Cinzel',serif",
              textTransform: "uppercase",
              letterSpacing: 1.5,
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
          gap: 10,
          marginBottom: includeGoingSecond ? 10 : 18,
          padding: "10px 12px",
          textAlign: "left",
          cursor: "pointer",
          color: includeGoingSecond ? "#fff" : "#aaa",
          background: includeGoingSecond ? `${T.glow || "rgba(255,255,255,0.04)"}` : "rgba(255,255,255,0.025)",
          border: `1px solid ${includeGoingSecond ? T.borderBright || "rgba(255,255,255,0.18)" : T.border || "rgba(255,255,255,0.08)"}`,
          borderRadius: 9,
          fontFamily: "'Cinzel',serif",
        }}
      >
        <span
          style={{
            width: 17,
            height: 17,
            borderRadius: 5,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
            fontSize: 10,
            color: "#fff",
            background: includeGoingSecond ? T.gradient || "#8b0000" : "rgba(255,255,255,0.04)",
            border: `1px solid ${includeGoingSecond ? T.borderBright || "#777" : "rgba(255,255,255,0.12)"}`,
          }}
        >
          {includeGoingSecond ? "✓" : ""}
        </span>
        <span style={{ flex: 1 }}>
          <span style={{ display: "block", fontSize: 9.5, fontWeight: 700, letterSpacing: 0.8 }}>
            Add a different plan when going second
          </span>
          <span style={{ display: "block", marginTop: 2, fontSize: 8.5, color: "#777", fontFamily: "'Crimson Text',serif", fontWeight: 400 }}>
            Optional — leave this off when the same swaps work either way.
          </span>
        </span>
        <span style={{ color: T.accent || "#999", fontSize: 12 }}>{includeGoingSecond ? "−" : "+"}</span>
      </button>

      {includeGoingSecond && (
        <div
          style={{
            marginBottom: 18,
            padding: 13,
            borderRadius: 11,
            background: "rgba(255,255,255,0.018)",
            border: `1px solid ${T.border || "rgba(255,255,255,0.08)"}`,
          }}
        >
          <div style={{ marginBottom: 10, fontSize: 9.5, color: T.accent || "#d4c090", letterSpacing: 1.5, textTransform: "uppercase", fontWeight: 700 }}>
            Going second
          </div>
          <div className="matchup-editor-swaps" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
            <CardSelector cards={expandCards(mainDeck)} label="OUT" selected={goingSecondOut} onChange={setGoingSecondOut} theme={T} />
            <CardSelector cards={expandCards(sideboard)} label="IN" selected={goingSecondIn} onChange={setGoingSecondIn} theme={T} />
          </div>
        </div>
      )}

      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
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
            border: `1px solid ${T.borderBright || "#e74c3c55"}`,
          }}
        >
          Save Matchup
        </button>
      </div>
    </div>
  );
}

// ── MATCHUP ROW ────────────────────────────────────────────────────────────
function MatchupRow({ m, idx, onEdit, onDelete, currentDeckLegend, theme }) {
  const T = theme || {};
  const matchupLegends = getMatchupLegends(m, currentDeckLegend);
  const legendLabel = matchupLegends.map(getLegendTitle).join(" / ");
  const goingSecond = getGoingSecondPlan(m);
  const showGoingSecond = hasGoingSecondPlan(m);

  return (
    <div
      className="matchup-row"
      style={{
        display: "grid",
        gridTemplateColumns: "320px 1fr 1fr",
        borderBottom: `1px solid ${T.border || "rgba(255,255,255,0.05)"}`,
        borderLeft: `3px solid ${MATCHUP_COLOR[m.type] || T.accent || "#888"}`,
        background: idx % 2 === 0
          ? `linear-gradient(90deg,${T.glow || "rgba(255,255,255,0.018)"},rgba(255,255,255,0.012))`
          : "rgba(0,0,0,0.08)",
        minHeight: 82,
      }}
    >
      <div style={{ padding: "12px 14px", display: "flex", alignItems: "center", gap: 12 }}>
        <LegendImageStrip
          legends={matchupLegends}
          fallback={m.deckName || "?"}
          matchupType={m.type}
          cardWidth={36}
          cardHeight={50}
          maxWidth={168}
        />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div
            style={{
              fontSize: 13.5,
              color: "#fff",
              fontFamily: "'Cinzel',serif",
              fontWeight: 700,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {m.deckName || "Opponent"}
          </div>
          {matchupLegends.length > 0 && (
            <div
              style={{
                fontSize: 9.5,
                color: "#999",
                fontFamily: "'Cinzel',serif",
                marginTop: 1,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={legendLabel}
            >
              {legendLabel}
            </div>
          )}
          <div style={{ fontSize: 9.5, color: MATCHUP_COLOR[m.type], marginTop: 3, letterSpacing: 0.4 }}>{m.type}</div>
        </div>
      </div>

      <div style={{ padding: "12px 11px", display: "flex", flexWrap: "wrap", gap: 6, alignContent: "center", alignItems: "center" }}>
        {m.out?.map((c, i) => (
          <Badge key={i} name={c.name} count={c.count} isOut />
        ))}
      </div>

      <div
        style={{
          padding: "12px 11px",
          display: "flex",
          flexWrap: "wrap",
          gap: 6,
          alignContent: "center",
          alignItems: "center",
          borderLeft: `1px solid ${T.border || "rgba(255,255,255,0.05)"}`,
        }}
      >
        {m.in?.map((c, i) => (
          <Badge key={i} name={c.name} count={c.count} isOut={false} />
        ))}
        <div style={{ marginLeft: "auto", display: "flex", gap: 5, alignSelf: "center" }}>
          <button
            onClick={() => onEdit(idx)}
            style={{
              background: "rgba(52,152,219,0.14)",
              border: "1px solid #3498db33",
              borderRadius: 6,
              cursor: "pointer",
              padding: "5px 8px",
              fontSize: 11,
              color: "#7ac",
            }}
          >
            ✏️
          </button>
          <button
            onClick={() => onDelete(idx)}
            style={{
              background: "rgba(231,76,60,0.14)",
              border: "1px solid #e74c3c33",
              borderRadius: 6,
              cursor: "pointer",
              padding: "5px 8px",
              fontSize: 11,
              color: "#e88",
            }}
          >
            🗑️
          </button>
        </div>
      </div>

      {showGoingSecond && (
        <div
          className="matchup-second-row"
          style={{
            gridColumn: "1 / -1",
            display: "grid",
            gridTemplateColumns: "320px 1fr 1fr",
            borderTop: `1px solid ${T.border || "rgba(255,255,255,0.05)"}`,
            background: "rgba(255,255,255,0.018)",
          }}
        >
          <div style={{ padding: "8px 14px", display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ color: T.accent || "#d4c090", fontSize: 9, fontWeight: 700, letterSpacing: 1.2, textTransform: "uppercase" }}>
              Going second
            </span>
            <span style={{ color: "#555", fontSize: 8, fontFamily: "'Crimson Text',serif" }}>alternate plan</span>
          </div>
          <div style={{ padding: "7px 11px", display: "flex", flexWrap: "wrap", gap: 5, alignItems: "center" }}>
            {goingSecond.out.map((card, index) => (
              <Badge key={`${card.name}-${index}`} name={card.name} count={card.count} isOut />
            ))}
          </div>
          <div style={{ padding: "7px 11px", display: "flex", flexWrap: "wrap", gap: 5, alignItems: "center", borderLeft: `1px solid ${T.border || "rgba(255,255,255,0.05)"}` }}>
            {goingSecond.in.map((card, index) => (
              <Badge key={`${card.name}-${index}`} name={card.name} count={card.count} isOut={false} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ── GUIDE PREVIEW ──────────────────────────────────────────────────────────
function PreviewMatchupRow({ m, idx, currentDeckLegend, theme }) {
  const T = theme || {};
  const matchupLegends = getMatchupLegends(m, currentDeckLegend);
  const legendLabel = matchupLegends.map(getLegendTitle).join(" / ");
  const goingSecond = getGoingSecondPlan(m);
  const showGoingSecond = hasGoingSecondPlan(m);
  const rowBg = idx % 2 === 0 ? `rgba(255,255,255,0.012)` : "transparent";

  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "310px 1fr 1fr",
        borderBottom: `1px solid ${T.border || "rgba(255,255,255,0.05)"}`,
        borderLeft: `3px solid ${MATCHUP_COLOR[m.type] || T.accent || "#888"}`,
        background: rowBg,
        minHeight: 80,
      }}
    >
      <div style={{ padding: "11px 14px", display: "flex", alignItems: "center", gap: 11 }}>
        <LegendImageStrip
          legends={matchupLegends}
          fallback={m.deckName || "?"}
          matchupType={m.type}
          cardWidth={34}
          cardHeight={48}
          maxWidth={156}
        />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div
            style={{
              fontSize: 13,
              color: "#fff",
              fontFamily: "'Cinzel',serif",
              fontWeight: 700,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {m.deckName || "Opponent"}
          </div>
          {matchupLegends.length > 0 && (
            <div
              style={{
                fontSize: 9.5,
                color: "#aaa",
                fontFamily: "'Cinzel',serif",
                marginTop: 1,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={legendLabel}
            >
              {legendLabel}
            </div>
          )}
          <div style={{ fontSize: 9.5, color: MATCHUP_COLOR[m.type], marginTop: 3, letterSpacing: 0.35 }}>{m.type}</div>
          {m.notes && (
            <div style={{ fontSize: 9.5, color: "#999", fontFamily: "'Crimson Text',serif", marginTop: 4, lineHeight: 1.4 }}>
              {m.notes}
            </div>
          )}
        </div>
      </div>

      <div style={{ padding: "11px 10px", display: "flex", flexWrap: "wrap", gap: 6, alignContent: "center", alignItems: "center" }}>
        {m.out?.map((c, i) => (
          <Badge key={i} name={c.name} count={c.count} isOut />
        ))}
      </div>

      <div
        style={{
          padding: "11px 10px",
          display: "flex",
          flexWrap: "wrap",
          gap: 6,
          alignContent: "center",
          alignItems: "center",
          borderLeft: `1px solid ${T.border || "rgba(255,255,255,0.05)"}`,
        }}
      >
        {m.in?.map((c, i) => (
          <Badge key={i} name={c.name} count={c.count} isOut={false} />
        ))}
      </div>

      {showGoingSecond && (
        <div
          style={{
            gridColumn: "1 / -1",
            display: "grid",
            gridTemplateColumns: "310px 1fr 1fr",
            borderTop: `1px solid ${T.border || "rgba(255,255,255,0.05)"}`,
            background: "rgba(255,255,255,0.018)",
          }}
        >
          <div style={{ padding: "7px 14px", color: T.accent || "#d4c090", fontSize: 8.5, fontWeight: 700, letterSpacing: 1.2, textTransform: "uppercase" }}>
            Going second
          </div>
          <div style={{ padding: "6px 10px", display: "flex", flexWrap: "wrap", gap: 5, alignItems: "center" }}>
            {goingSecond.out.map((card, index) => (
              <Badge key={`${card.name}-${index}`} name={card.name} count={card.count} isOut />
            ))}
          </div>
          <div style={{ padding: "6px 10px", display: "flex", flexWrap: "wrap", gap: 5, alignItems: "center", borderLeft: `1px solid ${T.border || "rgba(255,255,255,0.05)"}` }}>
            {goingSecond.in.map((card, index) => (
              <Badge key={`${card.name}-${index}`} name={card.name} count={card.count} isOut={false} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}



function PrintCardBadge({ card, isOut = false }) {
  if (!card?.name || !card?.count) return null;

  return (
    <div className={`print-badge ${isOut ? "is-out" : "is-in"}`}>
      <Thumb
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
  const tone = MATCHUP_COLOR[matchup.type] || "#999";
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
        fontFamily: "'Cinzel',serif",
        border: `1.5px solid ${T.borderBright || "rgba(255,80,30,0.18)"}`,
        borderRadius: 16,
        boxShadow: `0 28px 80px rgba(0,0,0,0.46), inset 0 1px 0 rgba(255,255,255,0.04)`,
      }}
    >
      {bgCard?.imageUrl && (
        <img
          src={`${PROXY_BASE}/api/image?url=${encodeURIComponent(bgCard.imageUrl)}`}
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
        <div style={{ textAlign: "center", padding: "24px 32px 11px" }}>
          {runes.length > 0 && (
            <div style={{ display: "flex", justifyContent: "center", gap: 5, marginBottom: 9 }}>
              {runes.map((r) => {
                const dom = r.name.replace(/\s*rune\s*/i, "").trim();
                const c = DOMAIN_COLORS[dom] || DOMAIN_COLORS.Colorless;
                return Array(Math.min(r.count, 12))
                  .fill(0)
                  .map((_, i) => (
                    <div
                      key={`${r.name}-${i}`}
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: "50%",
                        background: c.border,
                        boxShadow: `0 0 4px ${c.border}99`,
                        opacity: 0.8,
                      }}
                    />
                  ));
              })}
            </div>
          )}
          <h1
            style={{
              margin: "0 0 2px",
              fontSize: 34,
              fontWeight: 900,
              color: "#fff",
              letterSpacing: 2.8,
              textShadow: `0 0 28px ${T.glow || "rgba(255,100,50,0.38)"}`,
            }}
          >
            {deckName || "Deck Name"}
          </h1>
          <h2 style={{ margin: 0, fontSize: 12, fontWeight: 700, color: T.accent || "#b09070", letterSpacing: 5, opacity: 0.8 }}>
            Sideboard Quick Guide
          </h2>
        </div>

        <div
          style={{
            height: 1,
            background: `linear-gradient(90deg,transparent,${T.primary || "rgba(255,100,50,0.28)"},transparent)`,
            margin: "9px 28px 12px",
          }}
        />

        <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) 330px" }}>
          <div style={{ borderRight: `1px solid ${T.border || "rgba(255,255,255,0.05)"}` }}>
            <div style={{ padding: "10px 16px 8px", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <span style={{ fontSize: 14, fontWeight: 900, color: "#fff", letterSpacing: 1.4 }}>Sideboarding</span>
              <span style={{ fontSize: 9, color: T.accent || "#888", letterSpacing: 1 }}>{matchups.length} MATCHUPS</span>
            </div>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "310px 1fr 1fr",
                borderBottom: `1px solid ${T.borderBright || "rgba(255,80,30,0.18)"}`,
                background: T.glow,
              }}
            >
              <div />
              <div style={{ padding: "6px 10px", fontSize: 9.5, color: "#ff8888", letterSpacing: 2 }}>OUT</div>
              <div
                style={{
                  padding: "6px 10px",
                  fontSize: 9.5,
                  color: "#6effa8",
                  letterSpacing: 2,
                  borderLeft: `1px solid ${T.border || "rgba(255,255,255,0.05)"}`,
                }}
              >
                IN
              </div>
            </div>

            {matchups.length === 0 ? (
              <div style={{ padding: 16, color: "#2a2a2a", fontSize: 10, fontStyle: "italic" }}>No matchups added.</div>
            ) : (
              matchups.map((m, i) => (
                <PreviewMatchupRow key={i} m={m} idx={i} currentDeckLegend={bgCard} theme={T} />
              ))
            )}
          </div>

          <div style={{ padding: "14px 16px", display: "flex", flexDirection: "column", gap: 15, background: "rgba(0,0,0,0.12)" }}>
            {(legCard || cmpCard) && (
              <div style={{ display: "flex", gap: 12, justifyContent: "center" }}>
                {legCard && (
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 5 }}>
                    <div style={{ fontSize: 8, color: T.accent || "#d4c090", letterSpacing: 2.2, textTransform: "uppercase", fontWeight: 700 }}>
                      Legend
                    </div>
                    <FullCard name={legCard.name} wantedType="Legend" w={126} h={176} />
                    <div style={{ fontSize: 9.5, color: "#fff", fontWeight: 700, textAlign: "center", maxWidth: 126 }}>
                      {legCard.name.split(",")[0]}
                    </div>
                  </div>
                )}

                {cmpCard && (
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 5 }}>
                    <div style={{ fontSize: 8, color: "#b0b0d4", letterSpacing: 2.2, textTransform: "uppercase", fontWeight: 700 }}>
                      Champion
                    </div>
                    <FullCard name={cmpCard.name} wantedType="Champion" w={126} h={176} />
                    <div style={{ fontSize: 9.5, color: "#fff", fontWeight: 700, textAlign: "center", maxWidth: 126 }}>
                      {cmpCard.name.split(",")[0]}
                    </div>
                  </div>
                )}
              </div>
            )}

            {battlefields.length > 0 && (
              <div>
                <div style={{ fontSize: 10.5, fontWeight: 900, color: T.accent || "#fff", letterSpacing: 1.4, marginBottom: 7 }}>
                  Battlefields
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 7, alignItems: "center" }}>
                  {battlefields.map((b, i) => (
                    <BfCard key={i} name={b.name} note={b.note} />
                  ))}
                </div>
              </div>
            )}

            {runes.length > 0 && (
              <div>
                <div style={{ fontSize: 10.5, fontWeight: 900, color: T.accent || "#fff", letterSpacing: 1.4, marginBottom: 7 }}>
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
            padding: "10px 28px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            background: T.glow,
          }}
        >
          {author && <div style={{ fontSize: 9.5, color: T.accent || "#777", opacity: 0.82 }}>Prepared by {author}</div>}
          <div style={{ fontSize: 8.5, color: "#666", letterSpacing: 1.1 }}>RIFTBOUND MATCHUP GUIDE</div>
        </div>
      </div>
    </div>
  );
}

// ── DECK PREVIEW ───────────────────────────────────────────────────────────
function DeckPreviewLegacy({ parsed, theme }) {
  const { legend, champion, mainDeck, battlefields, runes, sideboard } = parsed;
  const T = theme || {};
  const ac = T.accent || "#c4a870";
  const SL = {
    fontSize: 9,
    marginBottom: 6,
    fontFamily: "'Cinzel',serif",
    textTransform: "uppercase",
    letterSpacing: 2,
    fontWeight: 700,
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {legend.length > 0 && (
        <div>
          <div style={{ ...SL, color: ac }}>Legend</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {legend.map((c, i) => (
              <div key={i} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 3 }}>
                <Thumb name={c.name} wantedType="Legend" w={54} h={76} border={`1px solid ${T.borderBright || "rgba(255,120,60,0.3)"}`} />
                <div
                  style={{
                    fontSize: 7.5,
                    color: "#888",
                    fontFamily: "'Cinzel',serif",
                    textAlign: "center",
                    maxWidth: 64,
                    lineHeight: 1.2,
                  }}
                >
                  {c.name.split(",")[0].slice(0, 12)}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {champion.length > 0 && (
        <div>
          <div style={{ ...SL, color: "#b0b0d4" }}>Champion</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {champion.map((c, i) => (
              <div key={i} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 3 }}>
                <Thumb
                  name={c.name}
                  wantedType="Champion"
                  w={54}
                  h={76}
                  border={`1px solid ${T.borderBright || "rgba(255,120,60,0.3)"}`}
                />
                <div
                  style={{
                    fontSize: 7.5,
                    color: "#888",
                    fontFamily: "'Cinzel',serif",
                    textAlign: "center",
                    maxWidth: 64,
                    lineHeight: 1.2,
                  }}
                >
                  {c.name.split(",")[0].slice(0, 12)}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {mainDeck.length > 0 && (
        <div>
          <div style={{ ...SL, color: "#aaa" }}>Main Deck ({mainDeck.reduce((s, c) => s + c.count, 0)} cards)</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {mainDeck.map((c, i) => (
              <div key={i} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 2 }}>
                <Thumb name={c.name} w={40} h={56} border={`1px solid ${T.border || "rgba(255,120,60,0.2)"}`} />
                <div
                  style={{
                    fontSize: 7,
                    color: "#666",
                    fontFamily: "'Cinzel',serif",
                    textAlign: "center",
                    maxWidth: 50,
                    lineHeight: 1.2,
                  }}
                >
                  {c.name.split(",")[0].slice(0, 10)}
                </div>
                <div style={{ fontSize: 8, color: ac, fontFamily: "'Cinzel',serif", fontWeight: 700 }}>×{c.count}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {battlefields.length > 0 && (
        <div>
          <div style={{ ...SL, color: "#c08040" }}>Battlefields</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            {battlefields.map((b, i) => (
              <BfCard key={i} name={b.name} note={b.note} />
            ))}
          </div>
        </div>
      )}

      {runes.length > 0 && (
        <div>
          <div style={{ ...SL, color: ac }}>Runes</div>
          {runes.map((r, i) => (
            <RuneRow key={i} name={r.name} count={r.count} />
          ))}
        </div>
      )}

      {sideboard.length > 0 && (
        <div>
          <div style={{ ...SL, color: "#6effa8" }}>Sideboard ({sideboard.reduce((s, c) => s + c.count, 0)} cards)</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {sideboard.map((c, i) => (
              <div key={i} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 2 }}>
                <Thumb name={c.name} w={40} h={56} border={`1px solid ${T.border || "rgba(100,255,160,0.2)"}`} />
                <div
                  style={{
                    fontSize: 7,
                    color: "#666",
                    fontFamily: "'Cinzel',serif",
                    textAlign: "center",
                    maxWidth: 50,
                    lineHeight: 1.2,
                  }}
                >
                  {c.name.split(",")[0].slice(0, 10)}
                </div>
                <div style={{ fontSize: 8, color: "#6effa8", fontFamily: "'Cinzel',serif", fontWeight: 700 }}>×{c.count}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function DeckPreviewSection({ title, meta, color, theme, children }) {
  const T = theme || {};

  return (
    <section
      style={{
        background: "linear-gradient(145deg,rgba(255,255,255,0.035),rgba(0,0,0,0.18))",
        border: `1px solid ${T.border || "rgba(255,255,255,0.08)"}`,
        borderRadius: 12,
        padding: 15,
        boxShadow: `inset 0 1px 0 rgba(255,255,255,0.035), 0 10px 28px rgba(0,0,0,0.16)`,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          marginBottom: 13,
          paddingBottom: 9,
          borderBottom: `1px solid ${T.border || "rgba(255,255,255,0.07)"}`,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: color,
              boxShadow: `0 0 10px ${color}`,
              flexShrink: 0,
            }}
          />
          <span style={{ fontSize: 11, fontWeight: 900, color: "#fff", letterSpacing: 1.8, textTransform: "uppercase" }}>
            {title}
          </span>
        </div>
        {meta && (
          <span
            style={{
              padding: "3px 8px",
              borderRadius: 20,
              background: `${color}18`,
              border: `1px solid ${color}40`,
              color,
              fontSize: 8.5,
              fontWeight: 700,
              letterSpacing: 0.8,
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
  const accent = sideboard ? "#6effa8" : T.accent || "#d4b070";

  return (
    <div style={{ width: 76, display: "flex", flexDirection: "column", alignItems: "center", gap: 5 }}>
      <div style={{ position: "relative" }}>
        <Thumb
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
            padding: "0 5px",
            borderRadius: 11,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "rgba(5,3,3,0.9)",
            border: `1px solid ${accent}88`,
            color: accent,
            fontSize: 10,
            fontWeight: 900,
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
          color: "#c7c0c0",
          fontSize: 8.2,
          fontFamily: "'Cinzel',serif",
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
  const accent = isLegend ? T.accent || "#e0b070" : "#b9b6ef";

  return (
    <div
      style={{
        minHeight: 212,
        display: "grid",
        gridTemplateColumns: "126px 1fr",
        alignItems: "center",
        gap: 17,
        padding: 14,
        borderRadius: 11,
        background: `linear-gradient(135deg,${T.glow || "rgba(255,120,60,0.1)"},rgba(0,0,0,0.22))`,
        border: `1px solid ${isLegend ? T.borderBright || "rgba(255,160,80,0.3)" : "rgba(185,182,239,0.25)"}`,
      }}
    >
      <FullCard name={entry.name} wantedType={type} w={126} h={176} />
      <div style={{ minWidth: 0 }}>
        <div style={{ color: accent, fontSize: 8.5, letterSpacing: 2.3, textTransform: "uppercase", marginBottom: 7 }}>
          {type}
        </div>
        <div style={{ color: "#fff", fontSize: 17, fontWeight: 900, lineHeight: 1.15, letterSpacing: 0.6 }}>
          {character || entry.name}
        </div>
        {subtitle && (
          <div style={{ color: "#aaa", fontSize: 10, lineHeight: 1.4, marginTop: 6, fontFamily: "'Crimson Text',serif" }}>
            {subtitle}
          </div>
        )}
        <div
          style={{
            width: 44,
            height: 2,
            marginTop: 12,
            borderRadius: 2,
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
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 18,
          padding: "15px 17px",
          borderRadius: 12,
          background: `linear-gradient(120deg,${T.glow || "rgba(255,120,60,0.12)"},rgba(255,255,255,0.025),rgba(0,0,0,0.18))`,
          border: `1px solid ${T.borderBright || "rgba(255,150,80,0.25)"}`,
        }}
      >
        <div style={{ padding: 12, borderRadius: 10, background: "rgba(60,200,120,0.045)", border: "1px solid rgba(60,200,120,0.13)" }}>
          <div style={{ color: "#fff", fontSize: 16, fontWeight: 900, letterSpacing: 1.4 }}>Deck Overview</div>
          <div style={{ color: "#777", fontSize: 9, marginTop: 4, fontFamily: "'Crimson Text',serif" }}>
            Visual card breakdown and sideboard composition
          </div>
        </div>
        <div style={{ display: "flex", gap: 7, flexWrap: "wrap", justifyContent: "flex-end" }}>
          {statItems.map(([value, label]) => (
            <div
              key={label}
              style={{
                minWidth: 57,
                padding: "6px 9px",
                textAlign: "center",
                borderRadius: 8,
                background: "rgba(0,0,0,0.25)",
                border: `1px solid ${T.border || "rgba(255,255,255,0.08)"}`,
              }}
            >
              <div style={{ color: T.accent || "#e0b070", fontSize: 14, fontWeight: 900 }}>{value}</div>
              <div style={{ color: "#777", fontSize: 7.5, letterSpacing: 1.1, textTransform: "uppercase" }}>{label}</div>
            </div>
          ))}
        </div>
      </div>

      {(legend.length > 0 || champion.length > 0) && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(300px,1fr))", gap: 14 }}>
          {legend.map((entry, index) => (
            <DeckPreviewFeatureCard key={`legend-${index}`} entry={entry} type="Legend" theme={T} />
          ))}
          {champion.map((entry, index) => (
            <DeckPreviewFeatureCard key={`champion-${index}`} entry={entry} type="Champion" theme={T} />
          ))}
        </div>
      )}

      {mainDeck.length > 0 && (
        <DeckPreviewSection title="Main Deck" meta={`${mainCount} cards · ${mainDeck.length} unique`} color={T.accent || "#d4b070"} theme={T}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "14px 10px", alignItems: "flex-start" }}>
            {mainDeck.map((card, index) => (
              <DeckPreviewCardTile key={`${card.name}-${index}`} card={card} theme={T} />
            ))}
          </div>
        </DeckPreviewSection>
      )}

      {(battlefields.length > 0 || runes.length > 0) && (
        <div style={{ display: "grid", gridTemplateColumns: battlefields.length && runes.length ? "minmax(0,1.45fr) minmax(240px,0.55fr)" : "1fr", gap: 14 }}>
          {battlefields.length > 0 && (
            <DeckPreviewSection title="Battlefields" meta={`${battlefields.reduce((sum, card) => sum + card.count, 0)} cards`} color="#e6a15b" theme={T}>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 9 }}>
                {battlefields.map((card, index) => (
                  <BfCard key={`${card.name}-${index}`} name={card.name} note={card.note} />
                ))}
              </div>
            </DeckPreviewSection>
          )}

          {runes.length > 0 && (
            <DeckPreviewSection title="Runes" meta={`${runeCount} total`} color={T.accent || "#d4b070"} theme={T}>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {runes.map((rune, index) => (
                  <RuneRow key={`${rune.name}-${index}`} name={rune.name} count={rune.count} />
                ))}
              </div>
            </DeckPreviewSection>
          )}
        </div>
      )}

      {sideboard.length > 0 && (
        <DeckPreviewSection title="Sideboard" meta={`${sideCount} cards · ${sideboard.length} unique`} color="#6effa8" theme={T}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "14px 10px", alignItems: "flex-start" }}>
            {sideboard.map((card, index) => (
              <DeckPreviewCardTile key={`${card.name}-${index}`} card={card} theme={T} sideboard />
            ))}
          </div>
        </DeckPreviewSection>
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
const DECK_LIMITS = { mainDeck: 40, sideboard: 8, runes: 12, battlefields: 3 };
const MAX_COPIES = 3;
const LIBRARY_DOMAINS = ["Fury", "Calm", "Mind", "Body", "Chaos", "Order", "Colorless"];
const LIBRARY_TYPES = ["Unit", "Spell", "Gear", "Legend", "Battlefield", "Rune"];
const LIBRARY_RARITIES = ["Common", "Uncommon", "Rare", "Epic", "Showcase"];
const LIBRARY_PAGE = 60;
const LIB_BTN = {
  background: "rgba(255,255,255,0.05)",
  border: "1px solid rgba(255,255,255,0.1)",
  borderRadius: 5,
  height: 22,
  color: "#ddd",
  fontSize: 13,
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
        padding: "5px 9px",
        fontSize: 8.5,
        color: active ? "#fff" : color || "#aaa",
        background: active ? `${color || "#888"}30` : "rgba(255,255,255,0.025)",
        border: `1px solid ${active ? color || "#aaa" : "rgba(255,255,255,0.08)"}`,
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
  const domainColor = DOMAIN_COLORS[card.domain?.[0]]?.border || "#888";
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
    <div style={{ display: "flex", flexDirection: "column", gap: 5, minWidth: 0 }}>
      <button
        onClick={canAdd ? onAdd : undefined}
        title={canAdd ? `${details}\n\nClick: ${addTitle}` : `${details}\n\n${addTitle}`}
        aria-label={`Add ${displayName}`}
        style={{
          position: "relative",
          padding: 0,
          width: "100%",
          aspectRatio: "744 / 1039",
          borderRadius: 8,
          overflow: "hidden",
          cursor: canAdd ? "pointer" : "not-allowed",
          background: "#120404",
          border: `1px solid ${count > 0 ? T.accent || domainColor : "rgba(255,255,255,0.08)"}`,
          boxShadow: count > 0 ? `0 0 0 1px ${T.accent || domainColor}55, 0 6px 16px rgba(0,0,0,0.5)` : "0 4px 12px rgba(0,0,0,0.4)",
          opacity: canAdd || count > 0 ? 1 : 0.55,
        }}
      >
        {card.imageUrl && !fail ? (
          <img
            src={`${PROXY_BASE}/api/image?url=${encodeURIComponent(card.imageUrl)}`}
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
          <div style={{ padding: 8, color: domainColor, fontSize: 10, fontFamily: "'Cinzel',serif", fontWeight: 700 }}>{displayName}</div>
        )}
        {count > 0 && (
          <span
            style={{
              position: "absolute",
              top: 6,
              right: 6,
              minWidth: 24,
              height: 24,
              padding: "0 6px",
              borderRadius: 12,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              background: "rgba(5,3,3,0.92)",
              border: `1px solid ${T.accent || "#d4b070"}`,
              color: T.accent || "#d4b070",
              fontSize: 11,
              fontWeight: 900,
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
              padding: "2px 6px",
              borderRadius: 6,
              background: "rgba(5,3,3,0.92)",
              color: "#b0b0d4",
              fontSize: 8,
              fontWeight: 900,
              fontFamily: "'Cinzel',serif",
              letterSpacing: 1,
            }}
          >
            CHAMPION
          </span>
        )}
      </button>
      <div
        title={displayName}
        style={{
          color: "#c7c0c0",
          fontSize: 8.5,
          fontFamily: "'Cinzel',serif",
          fontWeight: 700,
          lineHeight: 1.3,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
      >
        {displayName}
      </div>
      <div style={{ display: "flex", gap: 4 }}>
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
            style={{ ...LIB_BTN, padding: "0 6px", color: isChampion ? "#fff" : "#b0b0d4", background: isChampion ? "rgba(176,176,212,0.25)" : LIB_BTN.background }}
          >
            ★
          </button>
        )}
      </div>
    </div>
  );
}

function CardLibrary({ deckText, setDeckText, parsed, legend, ready, theme }) {
  const T = theme || {};
  const [query, setQuery] = useState("");
  const [types, setTypes] = useState([]);
  const [domains, setDomains] = useState([]);
  const [fitsLegend, setFitsLegend] = useState(false);
  const [energy, setEnergy] = useState("Any");
  const [rarity, setRarity] = useState("Any");
  const [set, setSet] = useState("Any");
  const [sort, setSort] = useState("set");
  const [target, setTarget] = useState("mainDeck");
  const [onlyInDeck, setOnlyInDeck] = useState(false);
  const [limit, setLimit] = useState(LIBRARY_PAGE);

  const sets = useMemo(() => {
    const map = new Map();
    for (const c of allCardsArr) if (c.setId) map.set(c.setId, c.setLabel || c.setId);
    return [...map.entries()];
  }, [ready]);

  const legendDomains = legend?.domain?.length ? [...legend.domain, "Colorless"] : null;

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
  }, [ready, query, types, domains, fitsLegend, legendDomains?.join(), energy, rarity, set, sort, onlyInDeck, counts]);

  useEffect(() => setLimit(LIBRARY_PAGE), [query, types, domains, fitsLegend, energy, rarity, set, sort, onlyInDeck]);

  const toggle = (list, setList, value) =>
    setList(list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);

  const resetFilters = () => {
    setQuery("");
    setTypes([]);
    setDomains([]);
    setFitsLegend(false);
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

  const startNewDeck = () => {
    if (!window.confirm("Start a new empty decklist? Your current decklist text will be replaced.")) return;
    setDeckText(EMPTY_DECK_TEXT);
  };

  const meter = (label, value, max) => (
    <div
      key={label}
      style={{
        padding: "6px 10px",
        borderRadius: 8,
        background: "rgba(0,0,0,0.25)",
        border: `1px solid ${value > max ? "#ff7b7b" : value === max ? "#6effa8" : "rgba(255,255,255,0.08)"}`,
        fontSize: 9,
        fontFamily: "'Cinzel',serif",
        color: "#aaa",
        whiteSpace: "nowrap",
      }}
    >
      {label} <strong style={{ color: value > max ? "#ff7b7b" : value === max ? "#6effa8" : "#fff" }}>{value}</strong>/{max}
    </div>
  );

  const selectStyle = { ...IS, width: "auto", padding: "6px 8px", fontSize: 10, borderColor: T.border };
  const visible = filtered.slice(0, limit);

  if (!ready) {
    return <div style={{ padding: 30, textAlign: "center", color: "#777", fontSize: 11 }}>Loading card library…</div>;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 900, letterSpacing: 2, color: "#fff" }}>Card Library</h2>
          <div style={{ marginTop: 4, fontSize: 9.5, color: "#888", fontFamily: "'Crimson Text',serif" }}>
            Click a card to add it to your decklist · {filtered.length} of {allCardsArr.length} cards
          </div>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          <div style={{ fontSize: 9, color: "#aaa", fontFamily: "'Cinzel',serif", padding: "6px 10px", borderRadius: 8, background: "rgba(0,0,0,0.25)", border: "1px solid rgba(255,255,255,0.08)" }}>
            Legend <strong style={{ color: "#d4c090" }}>{parsed.legend[0]?.name || "none"}</strong>
          </div>
          {meter("Main", totals.mainDeck, DECK_LIMITS.mainDeck)}
          {meter("Runes", totals.runes, DECK_LIMITS.runes)}
          {meter("Battlefields", totals.battlefields, DECK_LIMITS.battlefields)}
          {meter("Side", totals.sideboard, DECK_LIMITS.sideboard)}
          <button onClick={startNewDeck} style={{ ...BS, padding: "6px 10px", fontSize: 9, background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.1)" }}>
            New deck
          </button>
        </div>
      </div>

      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 8,
          padding: 10,
          borderRadius: 12,
          background: "rgba(0,0,0,0.2)",
          border: `1px solid ${T.border}`,
        }}
      >
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search name, card text or code (e.g. OGN-001)…"
            aria-label="Search cards"
            style={{ ...IS, flex: "1 1 240px", borderColor: T.border, padding: "8px 12px" }}
          />
          <div style={{ display: "flex", gap: 4, alignItems: "center" }} role="group" aria-label="Add cards to">
            <span style={{ ...LS, marginBottom: 0 }}>Add to</span>
            <LibraryChip active={target === "mainDeck"} color={T.accent} onClick={() => setTarget("mainDeck")}>
              MainDeck
            </LibraryChip>
            <LibraryChip active={target === "sideboard"} color="#6effa8" onClick={() => setTarget("sideboard")}>
              Sideboard
            </LibraryChip>
          </div>
        </div>

        <div style={{ display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center" }}>
          <span style={{ ...LS, marginBottom: 0, marginRight: 4 }}>Type</span>
          {LIBRARY_TYPES.map((t) => (
            <LibraryChip key={t} active={types.includes(t)} color={T.accent} onClick={() => toggle(types, setTypes, t)}>
              {t}
            </LibraryChip>
          ))}
        </div>

        <div style={{ display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center" }}>
          <span style={{ ...LS, marginBottom: 0, marginRight: 4 }}>Domain</span>
          {LIBRARY_DOMAINS.map((d) => (
            <LibraryChip key={d} active={domains.includes(d)} color={DOMAIN_COLORS[d].text} onClick={() => toggle(domains, setDomains, d)}>
              {d}
            </LibraryChip>
          ))}
          <LibraryChip
            active={fitsLegend}
            color="#d4c090"
            onClick={() => setFitsLegend((v) => !v)}
            title={legendDomains ? `Only cards playable with ${getLegendFullName(legend)} (${legend.domain.join(" / ")})` : "Add a Legend to your deck first"}
          >
            Fits my Legend
          </LibraryChip>
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <label style={{ ...LS, marginBottom: 0 }}>
            Energy{" "}
            <select value={energy} onChange={(e) => setEnergy(e.target.value)} style={selectStyle}>
              {["Any", "0", "1", "2", "3", "4", "5", "6", "7", "8+"].map((v) => (
                <option key={v} value={v}>{v}</option>
              ))}
            </select>
          </label>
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
          <LibraryChip active={onlyInDeck} color="#6effa8" onClick={() => setOnlyInDeck((v) => !v)}>
            In my deck
          </LibraryChip>
          <button onClick={resetFilters} style={{ ...BS, marginLeft: "auto", padding: "5px 10px", fontSize: 8.5, background: "transparent", border: "1px solid rgba(255,255,255,0.08)", color: "#888" }}>
            Reset filters
          </button>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div style={{ padding: 30, textAlign: "center", color: "#777", fontSize: 11, border: `1px dashed ${T.border}`, borderRadius: 11 }}>
          No cards match these filters.
        </div>
      ) : (
        <div className="library-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(118px, 1fr))", gap: "14px 10px" }}>
          {visible.map((card) => {
            const key = normalizeName(deckNameOf(card));
            const section = deckSectionForCard(card, target);
            const count =
              section === "mainDeck" || section === "sideboard"
                ? (counts.mainDeck.get(key) || 0) + (counts.sideboard.get(key) || 0)
                : counts[section].get(key) || 0;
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
          style={{ ...BS, alignSelf: "center", padding: "9px 22px", background: T.gradient, border: `1px solid ${T.borderBright}` }}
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
  fontSize: 9,
  color: "#888",
  marginBottom: 4,
  fontFamily: "'Cinzel',serif",
  textTransform: "uppercase",
  letterSpacing: 1.5,
};
const IS = {
  width: "100%",
  background: "rgba(255,255,255,0.045)",
  border: "1px solid rgba(255,255,255,0.09)",
  borderRadius: 7,
  padding: "7px 11px",
  color: "#fff",
  fontSize: 12,
  fontFamily: "'Cinzel',serif",
  outline: "none",
  boxSizing: "border-box",
};
const BS = {
  padding: "7px 16px",
  borderRadius: 7,
  cursor: "pointer",
  color: "#fff",
  fontSize: 11,
  fontFamily: "'Cinzel',serif",
  fontWeight: 700,
  border: "none",
};

function Box({ title, children, theme }) {
  const T = theme || {};
  return (
    <div
      style={{
        background: T.bgPanel || "rgba(13,2,2,0.88)",
        border: `1px solid ${T.border || "rgba(255,80,30,0.1)"}`,
        borderRadius: 11,
        padding: 14,
      }}
    >
      {title && (
        <h3
          style={{
            margin: "0 0 11px",
            fontSize: 8.5,
            fontWeight: 900,
            color: T.accent || "#c4a870",
            letterSpacing: 2.5,
            textTransform: "uppercase",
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

// ── MAIN APP ───────────────────────────────────────────────────────────────
export default function App() {
  const { ready, error, cardCount, legendCount } = useCardStore();
  const initialState = useMemo(() => loadGuideState(), []);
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
  const [savingPng, setSavingPng] = useState(false);
  const previewRef = useRef(null);
  const importRef = useRef(null);

  const parsed = useMemo(() => parseDecklist(deckText), [deckText]);
  const theme = useMemo(() => deriveTheme(parsed.runes), [parsed.runes]);
  const legendCard = parsed.legend[0];
  const bgLegend = legendCard ? lookupCard(legendCard.name, "Legend") : null;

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

  useEffect(() => {
    const id = window.setTimeout(() => {
      window.localStorage.setItem(GUIDE_STATE_KEY, JSON.stringify(currentGuideState));
      setSaveStatus("Autosaved");
    }, 250);

    return () => window.clearTimeout(id);
  }, [currentGuideState]);

  const saveStateNow = () => {
    window.localStorage.setItem(GUIDE_STATE_KEY, JSON.stringify(currentGuideState));
    setSaveStatus("Saved locally");
  };

  const exportState = () => {
    const filename = `${(deckName || "riftbound-guide").replace(/[^a-z0-9-_]/gi, "_").toLowerCase()}-state.json`;
    downloadTextFile(filename, JSON.stringify(currentGuideState, null, 2));
    setSaveStatus("Exported JSON");
  };

  const importState = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    try {
      const imported = sanitizeGuideState(JSON.parse(await file.text()));
      if (!imported) throw new Error("Invalid guide state file");

      setDeckName(imported.deckName);
      setAuthor(imported.author);
      setDeckText(imported.deckText);
      setMatchups(imported.matchups);
      setTab(imported.tab);
      setPanel(imported.panel);
      setEditing(null);
      setSaveStatus("Imported JSON");
    } catch (err) {
      console.error("Failed to import guide state:", err);
      alert("Could not import this guide state file.");
    }
  };

  const clearSavedState = () => {
    if (!window.confirm("Clear the saved guide in this browser?")) return;
    window.localStorage.removeItem(GUIDE_STATE_KEY);
    setSaveStatus("Saved state cleared");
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

  const statusColor = error ? "#ff8888" : !ready ? "#ffd97b" : "#6effa8";
  const statusBg = error ? "rgba(220,60,60,0.15)" : !ready ? "rgba(255,200,80,0.1)" : "rgba(60,200,120,0.1)";
  const statusText = error ? "⚠ run: node server.js" : !ready ? "⏳ Loading cards..." : `✓ ${cardCount} keys · ${legendCount} legends`;

  return (
    <div className="app-shell" style={{ minHeight:"100vh",  position: "relative", overflow: "hidden", background: theme.backgroundGradient || theme.bg, color:"#fff", fontFamily:"'Cinzel',serif" }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Cinzel:wght@400;700;900&family=Crimson+Text:ital,wght@0,400;0,600;1,400&display=swap');
        *{box-sizing:border-box}
        input,select,textarea{color:#fff!important}
        input::placeholder,textarea::placeholder{color:#333!important}
        select option{background:#140303;color:#fff}
        ::-webkit-scrollbar{width:5px;height:5px}
        ::-webkit-scrollbar-track{background:${theme.bg}}
        ::-webkit-scrollbar-thumb{background:${theme.scrollThumb};border-radius:3px}
        @keyframes spin{to{transform:rotate(360deg)}}

        .editor-sidebar{
          position:sticky;
          top:16px;
          align-self:start;
          max-height:calc(100vh - 32px);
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
            align-items:flex-start!important;
            flex-direction:column!important;
          }
          .topbar-actions{
            align-items:flex-start!important;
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

      {bgLegend?.imageUrl && (
        <img
          src={`${PROXY_BASE}/api/image?url=${encodeURIComponent(bgLegend.imageUrl)}`}
          alt=""
          style={{
            position: "fixed",
            inset: 0,
            width: "100%",
            height: "100%",
            objectFit: "cover",
            objectPosition: "top center",
            opacity: 0.08,
            filter: "blur(4px) saturate(1.3)",
            transform: "scale(1.1)",
            pointerEvents: "none",
            zIndex: 0,
          }}
        />
      )}

      <div
        className="topbar-shell"
        style={{
          background: theme.topbar,
          borderBottom: `1px solid ${theme.border}`,
          padding: "10px 24px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div style={{ fontWeight: 900, fontSize: 14, letterSpacing: 3, color: "#d4c090" }}>⚔️ RIFTBOUND GUIDE BUILDER</div>
        <div className="topbar-actions" style={{ display: "flex", alignItems: "center", gap: 12 }}>
          {parsed.runes.length > 0 && (
            <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
              {parsed.runes.map((r) => {
                const domain = r.name.replace(/\s*rune\s*/i, "").trim();
                const c = DOMAIN_COLORS[domain] || DOMAIN_COLORS.Colorless;
                return (
                  <div
                    key={r.name}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 3,
                      background: `${c.bg}cc`,
                      border: `1px solid ${c.border}55`,
                      borderRadius: 12,
                      padding: "2px 7px",
                    }}
                  >
                    <div style={{ width: 8, height: 8, borderRadius: "50%", background: c.border, boxShadow: `0 0 4px ${c.border}` }} />
                    <span style={{ fontSize: 8.5, color: c.text, fontFamily: "'Cinzel',serif" }}>
                      {r.count} {domain}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          <span
            style={{
              fontSize: 9,
              letterSpacing: 1,
              padding: "3px 10px",
              borderRadius: 20,
              background: statusBg,
              border: `1px solid ${statusColor}44`,
              color: statusColor,
            }}
          >
            {statusText}
          </span>

          <input ref={importRef} type="file" accept="application/json" onChange={importState} style={{ display: "none" }} />

          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            <button
              onClick={saveStateNow}
              title="Save this deck and sideboard plan in this browser"
              style={{ ...BS, fontSize: 9, padding: "5px 9px", background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.08)" }}
            >
              Save State
            </button>
            <button
              onClick={exportState}
              title="Download a JSON backup of this guide"
              style={{ ...BS, fontSize: 9, padding: "5px 9px", background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.08)" }}
            >
              Export
            </button>
            <button
              onClick={() => importRef.current?.click()}
              title="Import a previously exported guide JSON"
              style={{ ...BS, fontSize: 9, padding: "5px 9px", background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.08)" }}
            >
              Import
            </button>
            <button
              onClick={clearSavedState}
              title="Clear only the saved local browser state"
              style={{ ...BS, fontSize: 9, padding: "5px 9px", background: "rgba(231,76,60,0.12)", border: "1px solid rgba(231,76,60,0.24)", color: "#ffaaaa" }}
            >
              Clear
            </button>
            {saveStatus && <span style={{ fontSize: 8.5, color: theme.accent, opacity: 0.7 }}>{saveStatus}</span>}
          </div>

          <div style={{ display: "flex", gap: 6 }}>
            {["build", "preview"].map((t) => (
              <button
                key={t}
                onClick={() => setTab(t)}
                style={{
                  ...BS,
                  background: tab === t ? theme.gradient : "rgba(255,255,255,0.04)",
                  border: `1px solid ${tab === t ? theme.borderBright : "rgba(255,255,255,0.08)"}`,
                  textTransform: "capitalize",
                  letterSpacing: 1,
                }}
              >
                {t}
              </button>
            ))}
          </div>
        </div>
      </div>

      {error && (
        <div
          style={{
            background: `${theme.glow}`,
            borderBottom: `1px solid ${theme.border}`,
            padding: "7px 24px",
            fontSize: 11,
            color: "#ffb080",
            fontFamily: "'Courier New',monospace",
          }}
        >
          Start the proxy: <strong>npm install</strong> then <strong>node server.js</strong>
        </div>
      )}

      <div style={{ maxWidth: 1600, margin: "0 auto", padding: "18px 20px", position: "relative", zIndex: 1 }}>
        {tab === "build" && (
          <div className="build-layout" style={{ display: "grid", gridTemplateColumns: "320px minmax(0,1fr)", gap: 20 }}>
            <div className="editor-sidebar" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <Box title="Guide Info" theme={theme}>
                <div style={{ marginBottom: 10 }}>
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
                <div style={{ fontSize: 8.5, color: "#555", marginBottom: 8, lineHeight: 1.8 }}>
                  <span style={{ color: "#d4c090" }}>Legend:</span>{" · "}
                  <span style={{ color: "#b0b0d4" }}>Champion:</span>{" · "}
                  <span style={{ color: "#aaa" }}>MainDeck:</span>
                  <br />
                  <span style={{ color: "#c08040" }}>Battlefields:</span>{" · "}
                  <span style={{ color: "#a080c0" }}>Runes:</span>{" · "}
                  <span style={{ color: "#6effa8" }}>Sideboard:</span>
                </div>
                <textarea
                  value={deckText}
                  onChange={(e) => setDeckText(e.target.value)}
                  rows={30}
                  style={{
                    ...IS,
                    resize: "vertical",
                    fontFamily: "'Courier New',monospace",
                    fontSize: 11,
                    lineHeight: 1.85,
                    borderColor: theme.border,
                  }}
                />
              </Box>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ display: "flex", gap: 8, padding: 5, borderRadius: 11, background: "rgba(0,0,0,0.18)", border: `1px solid ${theme.border}` }}>
                {[
                  ["deck", "Deck Preview"],
                  ["library", "Card Library"],
                  ["matchups", "Sideboard Matchups"],
                ].map(([k, lbl]) => (
                  <button
                    key={k}
                    onClick={() => setPanel(k)}
                    style={{
                      ...BS,
                      fontSize: 11,
                      flex: 1,
                      padding: "9px 16px",
                      background: panel === k ? theme.gradient : "rgba(255,255,255,0.04)",
                      border: `1px solid ${panel === k ? theme.borderBright : "rgba(255,255,255,0.08)"}`,
                    }}
                  >
                    {lbl}
                  </button>
                ))}
              </div>

              {panel === "deck" && (
                <Box theme={theme}>
                  <DeckPreview parsed={parsed} theme={theme} />
                </Box>
              )}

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
                      gap: 18,
                      marginBottom: 16,
                      padding: "16px 18px",
                      borderRadius: 13,
                      background: `linear-gradient(120deg,${theme.glow},rgba(255,255,255,0.02),rgba(0,0,0,0.18))`,
                      border: `1px solid ${theme.borderBright}`,
                    }}
                  >
                    <div>
                      <h2 style={{ margin: 0, fontSize: 17, fontWeight: 900, letterSpacing: 2, color: "#fff" }}>Sideboard Matchups</h2>
                      <div style={{ marginTop: 5, fontSize: 9.5, color: "#888", fontFamily: "'Crimson Text',serif" }}>
                        Plan every swap before the match starts · {filteredMatchups.length === matchups.length ? matchups.length : `${filteredMatchups.length} of ${matchups.length}`} matchup{matchups.length === 1 ? "" : "s"}
                      </div>
                    </div>
                    {editing === null && (
                      <button
                        onClick={() => setEditing("new")}
                        style={{ ...BS, padding: "10px 18px", background: theme.gradient, border: `1px solid ${theme.borderBright}`, boxShadow: `0 8px 22px ${theme.glow}` }}
                      >
                        + Add Matchup
                      </button>
                    )}
                  </div>

                  {matchups.length > 0 && (
                    <div
                      className="matchup-tools"
                      style={{
                        display: "grid",
                        gridTemplateColumns: "minmax(240px,1fr) auto",
                        gap: 10,
                        alignItems: "center",
                        marginBottom: 14,
                        padding: 10,
                        borderRadius: 12,
                        background: "rgba(0,0,0,0.2)",
                        border: `1px solid ${theme.border}`,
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
                          padding: "9px 12px",
                        }}
                      />
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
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
                                padding: "7px 10px",
                                fontSize: 8.5,
                                color: active ? "#fff" : color,
                                background: active ? `${color}25` : "rgba(255,255,255,0.025)",
                                border: `1px solid ${active ? color : "rgba(255,255,255,0.08)"}`,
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
                        borderRadius: 11,
                        padding: 40,
                        textAlign: "center",
                        color: "#2a2a2a",
                      }}
                    >
                      <div style={{ fontSize: 26, marginBottom: 8 }}>⚔️</div>
                      <div style={{ fontFamily: "'Cinzel',serif", fontSize: 11, letterSpacing: 1 }}>
                        Add your first matchup to get started
                      </div>
                    </div>
                  ) : matchups.length > 0 ? (
                    <div
                      className="matchup-table-scroll"
                      style={{
                        background: theme.bgPanel,
                        border: `1px solid ${theme.border}`,
                        borderRadius: 14,
                        overflowX: "auto",
                        overflowY: "hidden",
                        boxShadow: "0 18px 48px rgba(0,0,0,0.22)",
                      }}
                    >
                      <div
                        className="matchup-table-head"
                        style={{
                          display: "grid",
                          gridTemplateColumns: "320px 1fr 1fr",
                          borderBottom: `1px solid ${theme.borderBright}`,
                          background: `${theme.glow}`,
                        }}
                      >
                        <div style={{ padding: "9px 14px", fontSize: 9.5, color: theme.accent, letterSpacing: 2 }}>MATCHUP</div>
                        <div style={{ padding: "9px 11px", fontSize: 9.5, color: "#ff8888", letterSpacing: 2 }}>TAKE OUT</div>
                        <div
                          style={{
                            padding: "9px 11px",
                            fontSize: 9.5,
                            color: "#6effa8",
                            letterSpacing: 2,
                            borderLeft: `1px solid ${theme.border}`,
                          }}
                        >
                          BRING IN
                        </div>
                      </div>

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
                        <div style={{ padding: "34px 18px", textAlign: "center", color: "#777", fontSize: 10.5, letterSpacing: 0.4 }}>
                          No matchups match these filters.
                          <button
                            onClick={() => {
                              setMatchupQuery("");
                              setMatchupTypeFilter("All");
                            }}
                            style={{ ...BS, marginLeft: 10, padding: "6px 9px", color: theme.accent, background: theme.glow, border: `1px solid ${theme.border}` }}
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
                gap: 10,
                alignItems: "center",
                marginBottom: 18,
                flexWrap: "wrap",
                padding: "12px 14px",
                borderRadius: 12,
                background: "rgba(0,0,0,0.18)",
                border: `1px solid ${theme.border}`,
              }}
            >
              <button
                onClick={() => window.print()}
                style={{
                  ...BS,
                  background: "rgba(255,255,255,0.07)",
                  border: `1px solid ${theme.borderBright}`,
                  color: "#fff",
                  padding: "9px 15px",
                }}
                title="Print a clean A4 sideboard-only guide or save it as PDF"
              >
                Print / Save PDF
              </button>

              <span style={{ fontSize: 9.5, color: "#888", fontFamily: "'Cinzel',serif", marginRight: "auto" }}>
                Export a clean sideboard guide for sharing or printing
              </span>

              <button
                onClick={savePreviewAsPng}
                disabled={savingPng}
                style={{
                  ...BS,
                  background: theme.gradient,
                  border: `1px solid ${theme.borderBright}`,
                  opacity: savingPng ? 0.65 : 1,
                  cursor: savingPng ? "wait" : "pointer",
                  padding: "9px 17px",
                  boxShadow: `0 8px 24px ${theme.glow}`,
                }}
              >
                {savingPng ? "Rendering PNG..." : "Save as PNG"}
              </button>
            </div>

            <div style={{ overflowX: "auto", padding: "6px 0 28px", display: "flex", justifyContent: "center" }}>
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
