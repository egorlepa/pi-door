# Release Pi Door

1. Update the version in `package.json`, add a section to [CHANGELOG.md](CHANGELOG.md), and update the release tag in [README.md](README.md) and [web/README.md](web/README.md).
2. Install dependencies and run type checks and tests from the repository root.

   ```sh
   bun install --frozen-lockfile
   bun run typecheck
   bun run test
   PI_DOOR_WEB_TEST_FIREFOX=1 bun test web/tests
   ```

3. Tag the release commit as `v<version>`. Use a clean Pi profile to test installation from the tag, upgrading from the previous version, and rolling back. Verify that `bun <agentDir>/git/github.com/egorlepa/pi-door/web/server.ts` starts directly without a separate clone or `bun install`, and that closing and reopening the browser reconnects to a running session.
4. Push `main` and the release tag, then create the GitHub Release. Include the tested Pi version, changes users will see, and any settings or service changes needed to upgrade. Keep previous tags available for rollback.
