# Repository Guidelines

## Project Structure

Development Intelligence Hub is a local-first Node.js dashboard. Start with `src/composition-root.js` to trace how the application is wired. Put validation and policy in `src/domain/`, state transitions in `src/services/`, and operating-system or remote integrations in `src/adapters/`. The browser HTML, CSS, and JavaScript live in `public/`. Tests live in `test/`, shared fixtures in `test-support/`, and launch and validation tools in `scripts/`. See [Architecture](docs/ARCHITECTURE.md) for service boundaries.

## Development Commands

Use Node.js 22 or later. Windows CI runs Node.js 22.

- `npm ci` installs dependencies from the committed lockfiles.
- `npm start` serves the dashboard in the foreground at `http://127.0.0.1:4173` for development. Start from a clean committed checkout.
- `npm test` runs the Node regression and distribution suites.
- `npm run setup:validation-browser` installs the matching headless Chromium for Playwright.
- `npm run validate:system` runs Node tests, JavaScript syntax checks, and browser fixtures from a clean committed worktree. Add `-- --all` for Docker and live UI checks with a healthy managed service. See [Operations](docs/OPERATIONS.md).

## Coding Style

Follow `.editorconfig` and use UTF-8, LF, two-space indentation, and a final newline. PowerShell uses four spaces and CRLF. Use JavaScript ES modules, kebab-case filenames such as `workflow-router.js`, and camelCase functions. Keep side effects behind explicit interfaces, validate inputs at trust boundaries, and return immutable projections. Keep `package-lock.json` and `npm-shrinkwrap.json` byte-identical when updating dependencies.

## Testing

Name tests `*.test.js` or `*.test.mjs` and use `node:test` with `node:assert/strict`. Run one file with `node --test test/workflow-router.test.js`. Add focused tests for behavior changes using temporary directories and fake remote transports. For permission changes, prove that unauthorized actions are rejected before a provider or transport is called. For recovery changes, cover partial writes and restarts.

## Commits and Pull Requests

Recent commits favor short imperative subjects such as `fix: handle incomplete task source` or `fix(github): isolate incoherent PR head observations`. Run `git diff --check` and use the [PR template](.github/pull_request_template.md). Explain the change and why it matters, link the issue or plan, and list tests, manual checks, and relevant failure cases. Keep credentials and private data out of changes and review evidence. Document any new authority and how to revoke it.
