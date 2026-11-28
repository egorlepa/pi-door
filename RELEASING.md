# Release Pi Door

1. Set the same version in `package.json` and `vscode/package.json`. Update the installation commands in the [README](README.md) and document the version of pi used for verification.
2. Build the `.vsix` with Bun and Node.js.

   ```sh
   cd vscode
   bun install --frozen-lockfile
   bun run typecheck
   bun test
   bun run package
   ```

3. Tag the release commit as `v<version>`. Use a clean pi profile to test installation from the tag, upgrading from the previous version, and rolling back. Test the `.vsix` in VS Code with the package at the matching tag.
4. Attach `pi-door-vscode-<version>.vsix` to the GitHub Release for the tag. List the compatible pi version, the changes in the release, and any manual changes to user settings. Keep previous tags and `.vsix` assets available for rollback.
