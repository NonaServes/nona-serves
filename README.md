# Nona Serves

A simple team app for Nona Church, built on Planning Center Services.

- **Volunteers** sign in with Planning Center, see where they're serving, chat with the people serving the same day, service or team, and get push reminders (3 days before and a kind note on the day).
- **Team leads** (team leaders in Planning Center) also see their team's roster with call/text buttons and can send team messages.
- **Coordinators** see every roster and chat, send messages to a day, a service or a team, and manage reminders and setup.

Only people scheduled in Planning Center for that day/service/team receive its messages.

## How it runs

One Cloudflare Worker (free plan): the app pages in `public/`, the server in `src/`, a D1 database (`nona-serves`), and a job every 5 minutes that syncs from Planning Center, sends scheduled messages and reminders, and delivers push notifications. Push notifications use Web Push directly (no outside service).

The Planning Center connection is **read-only**: it reads Services (plans, times, teams, positions) and People (names, phone numbers, emails).

## Secrets (Cloudflare dashboard → the Worker → Settings → Variables and Secrets, type *Secret*)

| Name | What |
|---|---|
| `PCO_APP_ID` | Planning Center personal access token: Application ID |
| `PCO_SECRET` | Planning Center personal access token: Secret |
| `OAUTH_CLIENT_ID` | Planning Center OAuth app (Sign in with Planning Center): Client ID |
| `OAUTH_CLIENT_SECRET` | Planning Center OAuth app: Secret |

Never put these in this repository.

## Settings in `wrangler.toml`

- `COORDINATOR_EMAILS`: people who are always coordinators (more can be added in the app's Setup page).
- `TIMEZONE`: used for reminder times and display.

## Deploys

Cloudflare Workers Builds deploys automatically from the `main` branch.
