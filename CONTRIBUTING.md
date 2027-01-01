# Contributing

## Development

Requirements: Node.js `>=22.19` (the store uses built-in `node:sqlite`) and
DSH Desktop `>=0.4.0-rc.2`.

```sh
npm ci
npm test
npm run check:privacy
```

Run `npm pack --dry-run` before proposing a release-related change and check
that the package contains the expected files.

After pushing, run `npm run check:ci` with an authenticated GitHub CLI and fix
any reported CI failure before continuing.

## Commit style

- Keep each commit focused on one independently revertable change.
- Use a short type prefix such as `feat:`, `fix:`, `docs:`, `test:`, `chore:`.
- Never commit App Secrets, real tenant/chat/message identifiers, or personal
  names from live chats. Use placeholders such as `oc_demo`, `ou_demo`, and
  example personas.

## Documentation

Repository documentation lives under `docs/`. Long-lived documents must be
indexed in the relevant `README.md`, carry a status line and a "when to read"
line, and stay within the repository's document budgets.
