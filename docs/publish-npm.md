# Publishing `harness-studio` to npm

The published package lives in `publish/harness-studio/`. Its `dist/` is assembled by
`scripts/build-package.mjs` from the workspace builds (plain JavaScript bundles of the server,
agent loop, providers, shared DTOs and the built web UI), so it is not committed.

1. Build the whole workspace from the repository root:

   ```bash
   npm run build
   npm run lint
   npm test
   ```

2. Assemble the package (also runs automatically as `prepack`):

   ```bash
   node publish/harness-studio/scripts/build-package.mjs
   ```

3. Check what will be shipped:

   ```bash
   cd publish/harness-studio
   npm pack --dry-run
   ```

4. Smoke-test a clean install (not the repo):

   ```bash
   npm pack
   mkdir %TEMP%\hs-install-test && cd %TEMP%\hs-install-test
   npm init -y && npm install <path-to>\harness-studio-0.1.0.tgz
   npx harness-studio --no-open --port 4799
   # → http://localhost:4799/api/health answers; Ctrl+C to stop
   ```

   Use an isolated `HARNESS_DATA_DIR` (or a throwaway `USERPROFILE`/`HOME`) if you do not want the
   test to touch your real `~/.harness`.

5. Publish (needs an npm account with access to the `harness-studio` name):

   ```bash
   npm login
   cd publish/harness-studio
   npm publish --access public
   ```

## Before the first publish

- Pick a licence. `publish/harness-studio/package.json` currently says `"license": "UNLICENSED"`;
  if the repository is opened up, add a `LICENSE` file and change the field (for example `MIT`)
  both here and in the root `package.json`.
- `repository`, `homepage` and `bugs` point at `https://github.com/sb7916696-hash/harness`.
- The tarball and `publish/harness-studio/dist/` are git-ignored.

## Notes

- The package needs Node.js 22 or newer. `better-sqlite3` and `node-pty` ship prebuilt binaries for
  common platforms.
- The published package never copies the repository's `.harness/` folder; `~/.harness` is created
  on the machine on first start.
- `publish/harness-studio/THIRD_PARTY_NOTICES.md` must stay in `files`.
