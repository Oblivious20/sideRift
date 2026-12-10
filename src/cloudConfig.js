// Supabase project used for Discord sign-in and cloud saves.
// Both values are safe to publish: the anon key only allows what the
// database's row-level security policies allow (each user can only read
// and write their own guides). See SETUP-CLOUD.md.
//
// Leave them empty to run SideRift without sign-in (browser-only saves).
export const SUPABASE_URL = "";
export const SUPABASE_ANON_KEY = "";
