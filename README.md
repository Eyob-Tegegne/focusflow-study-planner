![FocusFlow Study Planner by Enter Tech](assets/focusflow-banner.svg)

# FocusFlow Study Planner

### A study planner built for Computer Science students — offline-first, with cloud sync.

**FocusFlow** helps university students organize their courses, timetable, tasks, study sessions, and progress in one place. It was built for Computer Science students at Unity University in Ethiopia, where timetables can change and internet access is not always available — so FocusFlow works offline first and syncs to the cloud when a connection returns.

> **Announcement:** FocusFlow is currently for **Computer Science students only**. Updates for other departments are coming soon. Join our Telegram community — we will post updates there: [t.me/Enter_CS](https://t.me/Enter_CS)

Built by [Eyob Tegegne](https://github.com/Eyob-Tegegne) under **Enter Tech**, an Ethiopian community for students who want more than a degree. Explore computer science beyond the classroom with study guides, hands-on labs, and projects you can build with others.

---

## Why FocusFlow?

Many study apps assume a fixed timetable and constant internet. Real student life is different:

- Class times change, so **students enter and edit their own timetable**.
- Internet comes and goes, so **every change is saved on the device first** and synced later.
- Progress is more than a percentage, so FocusFlow shows **exactly how progress is calculated**.
- Students should not need an account just to start, so **guest mode works immediately**, with optional cloud accounts for sync across devices.

## Features

### Plan your studies
- **Full Computer Science curriculum** — 55 courses across Year 1 to Year 4, with course codes, credits, categories, and prerequisites.
- **Year and semester setup** — students confirm the courses they actually take, including special, repeat, elective, and custom courses.
- **Student-entered timetable** — add weekly class times and rooms, edit them whenever the university timetable changes, with overlap warnings.
- **Dashboard** — today's classes, top 3 priorities, upcoming assignments and exams, focus goal, and progress summary.
- **Task manager** — tasks linked to courses, with priority, due dates, and top-priority flags.
- **Smart study planner** — transparent suggestions that avoid class times and respect rest days, study windows, session length, and daily limits. Students accept or dismiss every suggestion; manual plans are never overwritten.
- **Assignments and exams** — deadlines, weights, status, and optional scores.

### Study and track progress
- **Focus timer** — preset and custom sessions, logged against a course and a daily goal.
- **Progress tracker without course notes** — students list chapter or topic names and mark each one *not started*, *learning*, *reviewed*, or *confident*.
- **Transparent progress formula** — 50% chapter coverage + 30% study activity + 20% tasks, confidence, and assessment results. Missing parts are labelled honestly instead of hidden.
- **Chapter reviews** — automatic review reminders after 1, 7, and 30 days.
- **Course difficulty and confidence ratings**, focus targets, and assessment scores.
- **Academic overview** — credits by category, completed courses, and a GPA estimate calculated only from grade points the student enters.
- **Study notes**, reminders with quiet hours, and optional browser notifications.

### Accounts, offline use, and sync
- **Guest mode** — no registration needed; data is saved on the student's device.
- **Cloud accounts** — email and password accounts with data synced across phone and computer.
- **Offline-first** — after the first load, the app opens offline. Changes save on the device first, survive closing and reopening the app, and upload automatically when internet returns. The older cloud copy never overwrites offline changes.
- **Conflict protection** — if two devices change data at the same time, FocusFlow asks which version to keep instead of silently overwriting.
- **Your data is yours** — export a JSON backup, import it again, or delete your data at any time.

### Design
- Mobile-first layout with bottom navigation on phones and a sidebar on larger screens.
- Enter Tech emerald theme with dark and light modes.
- Installable web app (PWA) with an offline app-shell cache.
- No frameworks and no CDN libraries — plain, readable HTML, CSS, and JavaScript.

## How offline sync works

```mermaid
flowchart LR
    A[Student makes a change] --> B[Saved on device immediately]
    B --> C{Internet available?}
    C -- Yes --> D[Synced to Supabase]
    C -- No --> E[Marked unsynced on device]
    E --> F[Internet returns]
    F --> D
    D --> G[Available on student's other devices]
```

Each signed-in student has one private data row in Supabase Postgres. Row Level Security policies require `auth.uid() = user_id` for every read and write, so no student can access another student's data.

## Tech stack

| Area | Technology |
| --- | --- |
| Frontend | HTML, CSS, vanilla JavaScript |
| Hosting | Netlify |
| Authentication | Supabase Auth (email and password) |
| Database | Supabase Postgres with Row Level Security |
| Offline | Service worker, localStorage, unsynced-change queue |
| Build step | None — the site is deployed as static files |

## Getting started

### Run locally (guest mode)

No installation or build step is required.

```bash
git clone https://github.com/Eyob-Tegegne/focusflow-study-planner.git
cd focusflow-study-planner
python3 -m http.server 8000
```

Then open `http://localhost:8000` in your browser. Guest mode and offline use work immediately.

> If you fork this project, replace the clone URL with your own repository address.

### Enable cloud accounts

Cloud accounts use your own free Supabase project:

1. Create a project at [supabase.com](https://supabase.com).
2. In the Supabase **SQL Editor**, run everything in [`supabase/schema.sql`](supabase/schema.sql).
3. Enable the **Email** provider under **Authentication → Providers**.
4. Copy your **Project URL** and **anon public key** from **Project Settings → API** into [`config.js`](config.js).
5. Deploy to Netlify, then add your Netlify address under Supabase **Authentication → URL Configuration** so confirmation and password-reset emails return students to the site.

The complete step-by-step guide, including testing and troubleshooting, is in [README-DEPLOY.md](README-DEPLOY.md).

> **Security note:** the Supabase anon public key is designed to be public; Row Level Security protects student data. Never commit or publish the `service_role` key — it bypasses all security rules.

### Deploy to Netlify

- **Build command:** leave empty
- **Publish directory:** `.`

You can drag and drop the project folder or ZIP in Netlify, or connect this GitHub repository for automatic deploys on every push.

## Project structure

```text
focusflow-study-planner/
├── index.html              Page shell
├── config.js               Supabase URL and anon public key
├── css/
│   └── styles.css          Enter Tech emerald theme, dark/light, responsive layout
├── js/
│   ├── app.js              App views, planner, timer, progress, offline sync
│   ├── supabase.js         Supabase Auth and sync client (plain fetch)
│   └── curriculum.js       55-course Computer Science curriculum
├── supabase/
│   └── schema.sql          Database table and Row Level Security policies
├── assets/
│   └── focusflow-banner.svg  GitHub and LinkedIn project banner
├── docs/
│   └── linkedin.md         Copy-ready LinkedIn project text and post
├── manifest.webmanifest    Installable web app metadata
├── sw.js                   Offline app-shell cache
├── icon.svg                FocusFlow graduate-cap logo
├── netlify.toml            Netlify and security-header configuration
├── _headers                Security headers
├── README-DEPLOY.md        Full Supabase and Netlify deployment guide
└── README.md               This file
```

## Privacy and security

- Guest data never leaves the student's device unless they create an account and choose to import it.
- Signed-in data is stored in the student's own database row, protected by Row Level Security.
- User-entered text is escaped before display to prevent script injection.
- Security headers, including a Content Security Policy, are configured for Netlify.
- Students can export or permanently delete their data from inside the app.

## Roadmap

- [ ] Support for other university departments
- [ ] A dedicated space for students to share ideas and opinions
- [ ] Custom domain
- [ ] Improved reminder notifications
- [ ] More curriculum versions as programs change

## Community

Join the Enter Tech community on Telegram for updates, study resources, and discussion:

**[Join on Telegram](https://t.me/Enter_CS)**

## Contributing

Contributions, ideas, and bug reports are welcome.

1. Fork the repository.
2. Create a branch for your change.
3. Test guest mode, offline changes, and sync before submitting.
4. Open a pull request explaining what changed and why.

Please do not commit real student data, passwords, or private API keys.

## Author

**Eyob Tegegne** — Computer Science student building practical software for students under Enter Tech.

- GitHub: [github.com/Eyob-Tegegne](https://github.com/Eyob-Tegegne)
- LinkedIn: [linkedin.com/in/eyob-tegegne](https://www.linkedin.com/in/eyob-tegegne)
- Telegram: [t.me/Enter_CS](https://t.me/Enter_CS)

## License

This project is open source under the [MIT License](LICENSE).


## Guest-mode data warning

New guest users are warned inside FocusFlow that, without an account, data is not saved in the cloud. Guest data is stored only in that browser on that device: closing the app or website does not delete it, but clearing browser/site data, using private/incognito mode, changing device/browser, or resetting the device can lose it. Guests are offered account creation, a downloadable JSON backup file, and backup import/restore. FocusFlow also reminds guests to download a fresh backup when their data has no recent backup.
