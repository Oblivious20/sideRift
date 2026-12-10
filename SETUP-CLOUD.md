# Setting up Discord sign-in and cloud saves

SideRift saves guides in the browser. To also save them to people's Discord
accounts, connect a free [Supabase](https://supabase.com) project. This takes
about 10 minutes and only needs doing once.

You need:
- a Supabase account (sign up with GitHub)
- a Discord account

## 1. Create the Supabase project

1. Go to <https://supabase.com/dashboard> and click **New project**.
2. Pick any name (e.g. `siderift`), set a database password (store it in a
   password manager; SideRift doesn't need it), choose a region close to you,
   and create the project.
3. When it's ready, open **SQL Editor**, paste the contents of
   [`supabase/schema.sql`](supabase/schema.sql) and click **Run**. This creates
   the `guides` table and the security rules that let each user see only their
   own guides.

## 2. Create the Discord application

1. Go to <https://discord.com/developers/applications> and click
   **New Application**. Name it `SideRift`.
2. Open **OAuth2** in the sidebar.
3. Copy the **Client ID**. Click **Reset Secret** and copy the
   **Client Secret**.
4. Leave this tab open — you'll add a redirect URL in step 3.

## 3. Connect Discord to Supabase

1. In Supabase, open **Authentication → Sign In / Providers → Discord**.
2. Turn it on and paste the Discord **Client ID** and **Client Secret**.
3. Copy the **Callback URL** shown there (it looks like
   `https://<project>.supabase.co/auth/v1/callback`) and save.
4. Back in the Discord developer portal, under **OAuth2 → Redirects**, click
   **Add Redirect**, paste that callback URL and **Save Changes**.

## 4. Tell Supabase where SideRift runs

In Supabase, open **Authentication → URL Configuration**:

- **Site URL:** `https://oblivious20.github.io/sideRift/`
- **Redirect URLs:** add both
  - `https://oblivious20.github.io/sideRift/`
  - `http://localhost:5173/` (for local development)

## 5. Add the project keys to SideRift

1. **Project URL:** take the project ID from your browser's address bar
   (`supabase.com/dashboard/project/<project-id>/...`). The URL is
   `https://<project-id>.supabase.co`. (It's also under the **Connect** button.)
2. **Key:** open **Project Settings → API Keys** and copy the
   **Publishable key** (`sb_publishable_...`). On older projects, use the
   **anon / public** key under **Legacy API keys**.
3. Put them in [`src/cloudConfig.js`](src/cloudConfig.js):

   ```js
   export const SUPABASE_URL = "https://<project-id>.supabase.co";
   export const SUPABASE_ANON_KEY = "sb_publishable_...";
   ```

   Both are meant to be public; the security rules from step 1 are what
   protect the data. **Never** put the secret key (`sb_secret_...`) or the
   `service_role` key here.
4. Commit and push. The site redeploys and shows a **Sign in** button.

If saving fails with "permission denied for table guides", re-run
[`supabase/schema.sql`](supabase/schema.sql): newer projects need the
`grant ... to authenticated` line in it.

## How syncing works

- Guides are always saved in the browser first, so SideRift works offline
  and signed out.
- When signed in, every edit is uploaded about a second later, and changes
  from other devices are fetched on sign-in, when you come back to the tab,
  or with **Sync now** in the account menu.
- If the same guide was edited on two devices, the most recent edit wins.
- Deleting a guide deletes it on all devices.
- Signing out keeps the guides in this browser and in the account.
