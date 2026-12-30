# FocusFlow Study Planner — Deploy Guide (Netlify + Supabase)

FocusFlow is a static website (HTML/CSS/JavaScript, no build step) plus
**Supabase** for accounts and sync. Netlify hosts the website files.
Supabase stores one private data row per student.

Guest mode works with no account and no setup. Accounts/sync start
working after Step 4.

Do the steps **in order**. You only do this setup once.

---

## Step 1 — Create a free Supabase project

1. Go to https://supabase.com and sign in (or create an account).
2. Click **New project**.
3. Name: `focusflow` (any name is fine).
4. Set a strong database password and save it somewhere safe.
   You do not put this password in the website.
5. Choose the region closest to Ethiopia if offered, then click
   **Create new project** and wait until it finishes loading.

## Step 2 — Create the database table and security rules

1. In your Supabase project, open **SQL Editor** (left sidebar).
2. Click **New query**.
3. Open the file `supabase/schema.sql` from this package, copy
   **everything** in it, and paste it into the SQL Editor.
4. Click **Run**.
5. You should see a success message. This created the table
   `public.user_state` and turned on **Row Level Security**, so
   each student can only read/write their own row.

> Running the same SQL again later is safe.

## Step 3 — Check Supabase Auth settings

1. Open **Authentication → Providers → Email**.
2. Make sure **Email** is enabled.
3. Decide about **Confirm email**:
   - **On (recommended):** students must click a confirmation
     link in their email before first sign-in. Safer.
   - **Off:** students can sign in immediately after registering.
     Easier for a first test with classmates.
   You can change this later.
4. Open **Authentication → URL Configuration**. You will add
   your Netlify address here in Step 6, after deploying.

## Step 4 — Put your Supabase keys into `config.js`

1. In Supabase, open **Project Settings → API**.
2. Copy the **Project URL** (looks like
   `https://abcdefgh.supabase.co`).
3. Copy the **anon public** key (a long text starting with `eyJ`).
4. Open `config.js` in this package and replace the two
   placeholders:

```js
window.FOCUSFLOW_CONFIG = {
  SUPABASE_URL: "https://abcdefgh.supabase.co",
  SUPABASE_ANON_KEY: "eyJ...your-anon-public-key..."
};
```

5. Save the file.

**Important:** the anon public key is safe to put in a website —
Row Level Security protects the data. **Never** put the
`service_role` key in `config.js` or anywhere public. That key
bypasses all security rules. If you ever expose it, reset it in
Supabase immediately.

## Step 5 — Deploy to Netlify

Option A — drag and drop (fastest):

1. Make sure `config.js` already has your real keys (Step 4).
2. Zip the **contents** of this folder so `index.html` is at the
   top level of the ZIP (not inside another folder).
   The provided `focusflow-netlify.zip` is already built this way —
   but if you edited `config.js` after unzipping, re-zip the
   contents, or use Option B.
3. Go to https://app.netlify.com and sign in.
4. Drag the ZIP onto the Netlify **Sites** page drop area
   ("Want to deploy a new site without connecting to Git?
   Drag and drop your site output folder here").
5. Netlify gives you an address like
   `https://random-name-123.netlify.app`. Open it and check
   FocusFlow loads.

Option B — deploy the folder:

1. In Netlify, click **Add new site → Deploy manually**.
2. Drag this whole folder (the one containing `index.html`).
3. If Netlify asks for build settings: **Build command: leave
   empty. Publish directory: `.`** (this folder).

To update the site later: edit files, then drag the folder/ZIP
onto the site's **Deploys** page again.

## Step 6 — Tell Supabase your Netlify address

Email confirmation and password-reset links must send students
back to your site. Supabase only allows addresses you list.

1. Copy your Netlify address, e.g.
   `https://random-name-123.netlify.app`
2. In Supabase, open **Authentication → URL Configuration**.
3. Set **Site URL** to your Netlify address.
4. Under **Redirect URLs**, add both:

```text
https://random-name-123.netlify.app
https://random-name-123.netlify.app/**
```

   (Replace with your real Netlify address.)
5. Click **Save**.

If you later add a custom domain, repeat this step with the new
address too.

## Step 7 — Test everything

Test in this order:

1. **Guest mode:** open the Netlify site in a private/incognito
   window. Set up courses, add a task and a timetable class.
   Refresh — data should still be there (saved on that device).
2. **Register:** Account → Create account with your email.
   If Confirm email is on, click the link in your email; it
   should bring you back to FocusFlow.
3. **Guest import:** if the device had guest data, FocusFlow
   asks whether to merge it into your account. Choose Merge.
4. **Sync test:** sign in with the same account in a second
   browser or on your phone. Your courses and tasks should
   appear. Add a task there, then refresh the first browser
   after signing in again — the task should be there.
5. **Password reset:** Account → Forgot password → open the
   email link → set a new password → sign in with it.
6. **Telegram button:** Help & About → Join on Telegram opens
   https://t.me/Enter_CS

## Step 8 — Custom domain (optional, later)

1. In Netlify: **Site settings → Domain management → Add a domain**.
2. Follow Netlify's DNS instructions at your domain registrar.
3. After the domain works, repeat **Step 6** with the new
   address so email links keep working.

---

## How sync works (for your understanding)

- Guest mode: data lives in the browser's localStorage on that
  one device. Clearing browser data deletes it — students can
  export a JSON backup from Account.
- Signed in: the same data document syncs to the student's own
  row in Supabase `public.user_state`. Changes save on the
  device first, then upload after a short pause. Offline
  changes are marked unsynced on the device, survive closing
  and reopening the app, and upload automatically when the
  connection returns — the older cloud copy never overwrites
  them. After the first load, the app itself also opens
  offline. Registering, signing in for the first time, and
  password reset still need internet.
- If two devices change data at the same time, FocusFlow asks
  which version to keep instead of silently overwriting.
  Otherwise it is last-write-wins.
- No student can read another student's row: the database
  policies in `supabase/schema.sql` require
  `auth.uid() = user_id` for every operation.

## Troubleshooting

**"Cloud accounts are not configured yet"**
`config.js` still has the placeholder values. Do Step 4, then
redeploy (Step 5).

**Confirmation / reset email never arrives**
Check spam. In Supabase: Authentication → Providers → Email —
confirm the provider is enabled. Supabase's built-in email has
low sending limits on the free plan; for many students, connect
your own SMTP later under Authentication → Emails.

**Email link opens an error page or the wrong site**
Your Netlify address is missing in Supabase Authentication →
URL Configuration. Redo Step 6 exactly, including the `/**` line.

**Sign-in works but sync shows "Sync problem"**
Most likely the SQL in Step 2 was not run, or was run in a
different project than the keys in `config.js`. Re-run
`supabase/schema.sql` in the same project whose URL/key you
copied, then sign out and in again.

**"Invalid API key"**
The anon key in `config.js` is wrong or has extra spaces/quotes.
Copy it again from Project Settings → API (anon public).

**Students see an old version after you update**
The service worker caches the app shell. It refreshes in the
background; closing and reopening the tab usually shows the new
version. `config.js` and `sw.js` are served with no-cache
headers for this reason.

## Files in this package

```text
index.html              Page shell
config.js               Your Supabase URL + anon key (edit this)
css/styles.css          All styling (emerald Enter Tech theme)
js/curriculum.js        55-course Unity University CS curriculum
js/supabase.js          Auth + sync client (plain fetch, readable)
js/app.js               The whole app: views, forms, planner, timer
supabase/schema.sql     Database table + Row Level Security
netlify.toml, _headers  Security headers for Netlify
manifest.webmanifest    Installable app metadata
sw.js                   Offline app-shell cache
icon.svg                Graduate-cap logo
assets/                 GitHub / LinkedIn project banner
docs/linkedin.md        Copy-ready LinkedIn project text and post
README.md               GitHub / LinkedIn project README
LICENSE                 MIT License
.gitignore              Files Git should not commit
README-DEPLOY.md        This guide
```

No frameworks and no CDN libraries are used, so the code stays
readable and the site keeps working even if a CDN is down.


## Guest-mode data warning

New guest users are warned inside FocusFlow that, without an account, data is not saved in the cloud. Guest data is stored only in that browser on that device: closing the app or website does not delete it, but clearing browser/site data, using private/incognito mode, changing device/browser, or resetting the device can lose it. Guests are offered account creation, a downloadable JSON backup file, and backup import/restore. FocusFlow also reminds guests to download a fresh backup when their data has no recent backup.
