# AGENTS.md

Instructions for AI agents (Claude Code, Codex, and others) working in this repository. People are welcome to read it too.

finder is a static-site hosting server: drop a folder or ZIP and it is published at `domain/name/`. It is plain Node.js with **no dependencies**; keep it that way unless a pull request explains why a package is worth it.

## Build and test

Node.js 22 or later (CI tests 22, 24 and 26: the Node.js versions that still get security fixes). There is nothing to install or build.

```sh
npm test                          # all tests (node --test)
node scripts/check-locales.js     # every locale has the same keys and placeholders as en.json
npm start                         # run locally on http://localhost:3000
```

- Tests that need Docker (`APPS=1`, in `test/apps.test.js`) skip themselves when Docker or the Node image is missing. Say so when you report results, rather than counting them as passed.
- CI (`.github/workflows/ci.yml`) runs the same commands on every push and pull request, on Node 22, 24 and 26.

## Layout

See "How it's built" in [README.md](README.md#how-its-built). The most sensitive files are `server.js` (routing), `lib/auth.js` (sign-in, session, page token), `lib/paths.js`, `lib/zip.js`, `lib/tar.js` (upload validation), `lib/proxy.js` and `lib/docker.js` (apps).

## Security rules

Every uploaded site is served from the **same origin** as the management screen. Read the [Security](README.md#security) section before changing anything in the list above. In particular:

1. **Do not weaken the sign-in checks.** The management API must keep requiring the page token (`X-Finder-Page`) on top of the session cookie, and must keep refusing requests a site's script could make (`fetch`, frames, same-origin popups). Site claims must keep following the app sign-in rule.
2. **Treat every upload as hostile.** Paths must stay inside the site folder; keep the size, file-count and zip-bomb limits. New archive or path handling needs a test with a malicious input.
3. **Keep the edge filters.** No service workers, `Clear-Site-Data` and `Cross-Origin-Opener-Policy` stripped from site responses, request headers containing `_` dropped, finder's cookies removed before a request reaches an app.
4. **Markdown and other rendered content** must keep escaping raw HTML and filtering link schemes.
5. **No secrets in the repository.** `.env` and `.env.*` are ignored; only `.env.example` and `deploy/env.example` are committed, with empty values.
6. **Never relax the app limits** (memory, CPU, processes, capabilities, read-only root) without saying so in the pull request.
7. A change that fixes a security issue comes with a test that fails before the fix.

## Done means

A change is finished only when all of these hold:

- [ ] `npm test` passes, and any skipped tests are named in the report.
- [ ] `node scripts/check-locales.js` passes. New user-facing strings are in `public/locales/en.json` and every other locale file (English text is acceptable for languages you cannot translate).
- [ ] Behaviour or settings that users see are documented in **both** `README.md` and `README.ko.md`; new environment variables also go into `.env.example`.
- [ ] Security-relevant changes follow the rules above and have tests.
- [ ] The work is on a branch with a pull request. The `ci` check is green, and the AI code review and security review have run, with every finding either fixed or answered in the pull request.
- [ ] Commit messages are short imperative English sentences, as in the history (`Stop page-token theft through same-origin popups`).
