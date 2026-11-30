# Release Pi Door

1. Set the same version in `package.json` and `vscode/package.json`. Update the tag and VSIX filename in the [installation guide](README.md).
2. Install dependencies, test the session service and VS Code client, then build the `.vsix`. Run these commands from the repository root.

   ```sh
   bun install --cwd ui --frozen-lockfile
   bun install --cwd vscode --frozen-lockfile
   bun run --cwd ui typecheck
   bun run --cwd ui test
   bun test shared/tests web/tests
   PI_DOOR_WEB_TEST_FIREFOX=1 bun test web/tests
   cd vscode
   bun run typecheck
   bun run package
   ```

3. Tag the release commit as `v<version>`. Use a clean Pi profile to test installation from the tag, upgrading from the previous version, and rolling back. Install the matching VSIX in a separate VS Code profile. Start the service from that tag, open one session in both clients, and close and reopen one client to check that it reconnects.
4. Push `main` and the release tag, then create the GitHub Release and attach `vscode/pi-door-vscode-<version>.vsix`. Include the tested Pi version, changes users will see, and any settings or service changes needed to upgrade. Keep previous tags and VSIX files available for rollback.
