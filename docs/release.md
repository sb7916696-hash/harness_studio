# Making a release

The Windows download is built, tested and published by `.github/workflows/release.yml`.

1. Set the new version in `publish/harness-studio/package.json`.
2. Commit it to `main` and push.
3. Push a tag with the same version, for example:

   ```bash
   git tag v0.1.1
   git push studio v0.1.1
   ```

The job builds the workspace on a clean machine, assembles `harness-studio-win-x64.zip`, installs it as a new
user would, starts, updates and removes it, and publishes it with its checksum. If any step fails, nothing is
published. "Run workflow" on the Actions page does the same without publishing.

## The same on your own computer

```bash
npm run build
node scripts/release/build-windows.mjs
```

`scripts/release/test-windows.ps1` then tests the result in a throwaway folder and profile.

## What goes in

- the program: `publish/harness-studio/scripts/build-package.mjs` puts it together from the workspace builds,
- the libraries it loads, in the versions `package-lock.json` pins (listed in `app/LIBRARIES.txt`),
- Node.js, so that users need nothing else.

No settings, skills, MCP servers, connectors, hooks or keys. `build-windows.mjs` looks for them, and for the
name and folders of whoever builds it, and stops if it finds any.

`install.ps1` is read from the `main` branch, so a change to it reaches new users as soon as it is pushed.
