# Dependency audit (3 December 2026)

Written for: reviewers and whoever owns the dependency upgrades. `pnpm audit --prod` against both repositories. **This audit does not pass.** Nothing was upgraded.

## Frontend critical advisories: whether they appear to apply
| Advisory | Precondition (from the advisory) | Here |
|---|---|---|
| [Next.js image optimizer, AVIF](https://github.com/advisories/GHSA-2xp9-vwfh-vxw4) (fixed 15.5.24) | libheif through `sharp` | `sharp` is not in the lockfile. Appears not to apply |
| [Next.js image optimizer, SVG](https://github.com/advisories/GHSA-2464-fhr4-w9xw) (fixed 15.5.28) | glibc Linux, image optimization with `sharp` | The image is Alpine (musl) without `sharp`. Appears not to apply |
| [Next.js on Windows hosts](https://github.com/advisories/GHSA-p293-qw3h-jr36) (fixed 15.5.24) | Windows filesystem | Linux containers. Does not apply to deployments |
| [Sentry tunnel route](https://github.com/advisories/GHSA-mchm-gjx6-7h55) (fixed 10.75.2) | `tunnelRoute` set | Not set. Does not apply |

These are readings of the repository, not tests against a deployment. Next.js 14.2.35 has no fix in its line: the fixes need Next.js 15, a major upgrade. As a cheap extra safeguard, `images.unoptimized: true` would turn the optimizer off (the app uses plain `<img>` on the sign-in page); not changed here.

## Backend high advisories: direct dependencies to deal with first
- `fastify` 5.8.5 (4: request validation and routing bypasses): 5.12.2 or later.
- `drizzle-orm` 0.44.7 (SQL injection through identifiers): 0.45.2. No use of caller-supplied identifiers was looked for beyond workbooks.
- `xlsx` 0.18.5 (prototype pollution, ReDoS; **no fixed release on npm**): used by prospect import (`import.routes.ts`, `import-prospects.service.ts`), not by workbooks. Needs replacing or the vendor's build.
- `nodemailer`, `ws`, `find-my-way`, `axios`, `undici`: newer releases exist.
Applicability of each backend advisory was **not** assessed.

## Counts
### backend (develop 31a48072): 0 critical, 52 high, 62 moderate, 4 low

| Package | Installed | Critical or high advisories | Worst |
|---|---|--:|---|
| axios | 1.19.0 | 7 | high |
| brace-expansion | 1.1.18, 2.1.1 | 7 | high |
| fast-uri | 3.1.2 | 7 | high |
| fastify | 5.8.5 | 4 | high |
| undici | 6.27.0 | 4 | high |
| follow-redirects | 1.16.0 | 3 | high |
| js-yaml | 4.2.0 | 3 | high |
| nanoid | 3.3.12 | 2 | high |
| nodemailer | 9.0.1, 9.0.3 | 2 | high |
| xlsx | 0.18.5 | 2 | high |
| aws-cdk-lib | 2.258.0 | 1 | high |
| dd-trace | 5.109.0 | 1 | high |
| deepmerge-ts | 7.1.5 | 1 | high |
| drizzle-orm | 0.44.7 | 1 | high |
| find-my-way | 9.6.0 | 1 | high |
| ip-address | 10.2.0 | 1 | high |
| linkify-it | 5.0.1 | 1 | high |
| ws | 8.22.0 | 1 | high |
| zod | 3.25.76 | 1 | high |

### frontend (develop f65daa7): 4 critical, 35 high, 29 moderate, 10 low

| Package | Installed | Critical or high advisories | Worst |
|---|---|--:|---|
| next | 14.2.35 | 12 | critical |
| @sentry/nextjs | 10.58.0 | 1 | critical |
| brace-expansion | 2.1.1, 5.0.6 | 10 | high |
| fast-uri | 3.1.2 | 7 | high |
| browserslist | 4.28.2 | 2 | high |
| nanoid | 3.3.12 | 2 | high |
| postcss | 8.4.31, 8.5.15 | 2 | high |
| @tiptap/core | 3.27.3 | 1 | high |
| prosemirror-view | 1.42.0 | 1 | high |
| source-map-js | 1.2.1 | 1 | high |
