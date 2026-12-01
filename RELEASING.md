# Release Pi Door

1. Set the same version in `package.json` and `vscode/package.json`. Add a section to [CHANGELOG.md](CHANGELOG.md), and update the tag and VSIX filename in [README.md](README.md) and [web/README.md](web/README.md).
2. Install dependencies, test the session service and VS Code client, then build the `.vsix`. Run these commands from the repository root.

   ```sh
   bun install --frozen-lockfile
   bun install --cwd vscode --frozen-lockfile
   bun run typecheck
   bun run test
   PI_DOOR_WEB_TEST_FIREFOX=1 bun test web/tests
   cd vscode
   bun run typecheck
   bun run package
   ```

3. Tag the release commit as `v<version>`. Use a clean Pi profile to test installation from the tag, upgrading from the previous version, and rolling back. Verify that `bun <agentDir>/git/github.com/egorlepa/pi-door/web/server.ts` starts directly without a separate clone or `bun install`. Install the matching VSIX in a separate VS Code profile, open one session in both clients, and close and reopen one client to check that it reconnects.
4. Push `main` and the release tag, then create the GitHub Release and attach `vscode/pi-door-vscode-<version>.vsix`. Include the tested Pi version, changes users will see, and any settings or service changes needed to upgrade. Keep previous tags and VSIX files available for rollback.
