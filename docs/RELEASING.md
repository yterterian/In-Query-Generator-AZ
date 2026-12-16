# Extension release checklist

Use a short-lived branch and a pull request into `main`. Keep migrations, tests and operational instructions in Git. Keep local credentials, editor state, logs and generated VSIX files out of Git.

## Prepare a candidate

1. Use Node.js 24 to match CI. Run `npm ci` in a clean checkout. Confirm the version in `package.json`, the lockfile and the [release notes](../ReadMe.md) agrees. To change it, use `npm version <version> --no-git-tag-version` and edit the notes.
2. Run `npm audit`, `npm run lint`, `npm run test:pure`, `npm run test:csv` and `npm test`. The last command launches VS Code and exercises the clipboard. Use an isolated desktop or CI for that suite.
3. Review the [CI workflow](../.github/workflows/cy.yml) results on Windows, Linux and macOS, plus CodeQL. Check that the jobs tested the intended commit. A queued or cancelled job provides no test result.
4. For telemetry changes, check compatibility with older clients and follow the [database runbook](../supabase/README.md). Deploy compatible server changes separately before shipping a client that needs them.

## Package and publish

1. From the reviewed commit on `main`, run `npm ci` and `npm run package`. Confirm the version and inspect the VSIX as a ZIP. Expect two packaging files and seven extension files covering the manifest, README, licence, privacy statement, two images and bundled JavaScript. Investigate any additional files, especially SQL, local configuration or logs.
2. Install the candidate in an isolated VS Code profile. Test direct paste, header selection, cancellation, quoted values and telemetry opt-out. Check that the README and privacy links work.
3. After release approval, tag that commit as `v<version>` and push the tag. Publish the inspected file with `npx --no-install vsce publish --packagePath <file.vsix>` using an authorised publisher account. CI uploads build artifacts only. Merging and tagging do not publish.
4. Verify the Marketplace version and installation. Monitor telemetry errors using aggregate counts. A client fix needs a new version. Database rollback is a separate decision.
