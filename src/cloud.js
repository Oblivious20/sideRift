// Cloud saves: Discord sign-in through Supabase Auth, guides stored in the
// `guides` table (one row per guide, see supabase/schema.sql).
//
// The browser's local library stays the source of truth for the UI, so the
// app works offline and signed out. When signed in, it is mirrored to the
// cloud: each guide carries `savedAt`, and on sync the newer copy wins.
import { createClient } from "@supabase/supabase-js";
import { SUPABASE_ANON_KEY, SUPABASE_URL } from "./cloudConfig";

export const cloudEnabled = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);

export const supabase = cloudEnabled
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: "pkce" },
    })
  : null;

// Where Discord sends the user back after signing in: this page, without
// any query string or hash.
function returnUrl() {
  const { origin, pathname } = window.location;
  return `${origin}${pathname}`;
}

export async function signInWithDiscord() {
  if (!supabase) return;
  const { error } = await supabase.auth.signInWithOAuth({
    provider: "discord",
    options: { redirectTo: returnUrl(), scopes: "identify" },
  });
  if (error) throw error;
}

export async function signOut() {
  if (!supabase) return;
  await supabase.auth.signOut();
}

// Display name + avatar from the Discord identity.
export function describeUser(user) {
  if (!user) return null;
  const meta = user.user_metadata || {};
  return {
    id: user.id,
    name: meta.custom_claims?.global_name || meta.full_name || meta.name || meta.user_name || "Discord user",
    avatar: meta.avatar_url || meta.picture || null,
  };
}

// The database client; tests swap in a fake.
let db = supabase;
export function setClientForTests(client) {
  db = client;
}

const time = (iso) => {
  const t = Date.parse(iso || "");
  return Number.isNaN(t) ? 0 : t;
};

export async function upsertGuide(id, state) {
  if (!db) return;
  const { error } = await db
    .from("guides")
    .upsert(
      { id, data: state, deleted: false, updated_at: state.savedAt || new Date().toISOString() },
      { onConflict: "user_id,id" }
    );
  if (error) throw error;
}

// Deletes are kept as "deleted" rows so other devices learn about them
// instead of re-uploading their own copy.
export async function deleteGuideRemote(id, deletedAt = new Date().toISOString()) {
  if (!db) return;
  const { error } = await db
    .from("guides")
    .upsert({ id, data: {}, deleted: true, updated_at: deletedAt }, { onConflict: "user_id,id" });
  if (error) throw error;
}

// Two-way merge between the local library and the user's cloud guides.
// Mutates `lib` and reports which local guides were replaced or removed.
//   lib = { activeId, order, guides: {id: state}, deleted: {id: deletedAtIso} }
export async function syncLibrary(lib, sanitize) {
  if (!db) return { replaced: [], removed: [] };

  const { data: rows, error } = await db.from("guides").select("id, data, deleted, updated_at");
  if (error) throw error;

  const replaced = [];
  const removed = [];
  const remote = new Map((rows || []).map((row) => [row.id, row]));
  lib.deleted = lib.deleted || {};

  // Deletes made on this device while offline or signed out.
  for (const [id, deletedAt] of Object.entries(lib.deleted)) {
    const row = remote.get(id);
    if (!row || (!row.deleted && time(deletedAt) >= time(row.updated_at))) {
      await deleteGuideRemote(id, deletedAt);
      remote.set(id, { id, deleted: true, updated_at: deletedAt });
    }
  }

  for (const row of remote.values()) {
    const local = lib.guides[row.id];
    const cloudIsNewer = !local || time(row.updated_at) > time(local.savedAt);

    if (row.deleted) {
      // Deleted elsewhere after our last edit: drop our copy too.
      if (local && time(row.updated_at) >= time(local.savedAt)) {
        delete lib.guides[row.id];
        lib.order = lib.order.filter((id) => id !== row.id);
        removed.push(row.id);
      }
      continue;
    }

    if (cloudIsNewer && !lib.deleted[row.id]) {
      const state = sanitize(row.data);
      if (!state) continue;
      lib.guides[row.id] = { ...state, savedAt: row.updated_at };
      if (!lib.order.includes(row.id)) lib.order.push(row.id);
      replaced.push(row.id);
    }
  }

  // Upload local guides the cloud doesn't have yet, or has an older copy of.
  for (const id of lib.order) {
    const row = remote.get(id);
    if (!row || time(lib.guides[id].savedAt) > time(row.updated_at)) {
      await upsertGuide(id, lib.guides[id]);
    }
  }

  lib.deleted = {};
  lib.order.sort((a, b) => time(lib.guides[b].savedAt) - time(lib.guides[a].savedAt));
  return { replaced, removed };
}
