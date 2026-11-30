# jerrykhh profile (v4)

Personal portfolio and blog built with **Next.js (vinext)** on **Cloudflare Workers**, Tailwind CSS, shadcn/ui, and static markdown content.

## Routes

- `/` — intro, tech stack, featured work
- `/project`, `/project/[slug]`
- `/blog`, `/blog/[slug]`
- `/ext/link` — shareable contact card

## Content

- Profile/home copy: `config/profile.ts`
- Blog posts: `content/blog/*.md`
- Projects: `content/projects/*.md`
- Assets: `public/blog`, `public/project`, `public/profile`

## Development

```sh
npm install
npm run dev
```

## Build & deploy (Cloudflare Workers)

```sh
npm run build
npm run start   # local Worker preview
npm run deploy  # vinext-cloudflare deploy
```

Workers (see `cloudflare.config.ts`, selected by Vite/`--env` mode):

| Mode | Worker | Typical URL |
| --- | --- | --- |
| `production` | `jerrykhh-profile` | `https://owner.bytesio.net` |
| `development` | `jerrykhh-profile-development` | Workers.dev URL for that Worker (attach a custom domain in the dashboard if you want one) |

```sh
npm run deploy:production    # vinext-cloudflare deploy --env production
npm run deploy:development   # vinext-cloudflare deploy --env development
```

### GitHub Actions (`.github/workflows/release.yml`)

| Branch | What runs |
| --- | --- |
| `main` | release-please; deploy **production** Worker when a GitHub release is created |
| `development` | typecheck + vitest, then deploy **development** Worker |

### GitHub Actions secrets

Set these repository secrets (Settings → Secrets and variables → Actions):

| Secret | Purpose |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | API token with Workers edit (e.g. template **Edit Cloudflare Workers**) |
| `CLOUDFLARE_ACCOUNT_ID` | Account ID that owns the profile Workers |

`GITHUB_TOKEN` is provided by Actions for release-please; no PAT secret is required.
