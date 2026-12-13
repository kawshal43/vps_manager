# Website deployment and publishing plan

VPS Manager will let a user publish a website from a folder on the VPS, update a registered site from a new build, and follow either job through verification or recovery. This plan extends the existing [Websites & Deployments feature](websites-deployments.md).

The first release will support finished static builds on Ubuntu with Nginx and updates to registered Docker Compose projects. First-time Compose publishing follows once the app can provision and recover the selected services safely. Database migrations require a dedicated workflow.

## Publish from Files

1. The user opens or creates a directory on the connected VPS and uploads the build. Add **Deploy here** to the Files toolbar and bind it to the current directory and SSH session. Show the full folder path and server in the wizard. If a transfer into the folder is still running, show its progress before scanning. Warn before writing into a known live document root or release and offer the staged update workflow.
2. Inspect the folder and suggest the deployment type. A static build starts at the directory containing the finished `index.html` and its assets. Prefill the display name from the directory. Ask for the domain or subdomain, optional aliases, HTTPS choice, and the first route to check. Suggest `/` for a static site. Read the server identity from the SSH session and verify the intended public address separately.
3. Check that the source is dedicated to this website and that the chosen names and paths are available. If the source or domain already belongs to a managed site, offer **Update existing website**. For an unmanaged route or a shared directory, identify the conflict and let the operator resolve it before publishing.
4. Show a single final preview with the source, server, domain, files, routing and TLS changes, and recovery behavior. After confirmation, copy the source into a verified, versioned release and serve that release. The source folder remains the place to prepare uploads.
5. Write the site-specific Nginx configuration using the server's existing publishing permissions. Validate the effective configuration with the candidate route in place before reloading. Serialize changes to shared routing. If publication fails, undo the app-owned changes after verifying that they still belong to the job, then check the resulting configuration. Preserve the uploaded source for another attempt.
6. Verify the intended release at the origin and public URL with the requested hostname. Record the site and its first job in **Websites & Deployments**, so future updates use the same mapping and history. Distinguish **Ready on the VPS**, **Waiting for DNS**, **HTTPS needs attention**, and **Live**.

When the app can verify the correct DNS target, show the exact record the user needs to set. A configured DNS integration may make only the changes approved in the preview. Use an existing valid certificate or an approved certificate issuance flow, and verify HTTPS before marking an HTTPS site live. Keep a DNS or HTTPS wait visible and offer **Check again** without starting a new deployment. [Nginx configuration testing](https://nginx.org/en/docs/switches.html) · [ACME validation requirements](https://letsencrypt.org/docs/challenge-types/)

## Update a registered website

| Mode           | Intended behavior                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Complete build | Compare the complete deployable source with the active release and preview all additions, changes, and removals.             |
| Patch          | Let the user select individual files or directories from the diff. Add or replace those paths and preserve other files.      |
| Rebuild        | Rebuild the current source when explicitly requested. For a normal update with an identical manifest, report **No changes**. |

Use the current folder, ZIP, remote source directory, and exact Git revision support where appropriate. Resolve relative paths beneath the site root. Report every unmatched patch path, protected entry, file-versus-folder conflict, and case collision before staging. Keep track of ZIP exclusions so migration files still appear in the preview checks. Revalidate the entire relevant source manifest against the preview, including new paths, before staging.

For a static release, validate the entry page, asset references, and any precompressed versions as a set. Include the complete release on the VPS even when only a few files require transfer. Keep explicitly identified, content-hashed assets from the previous build reachable for a bounded compatibility window when needed by open tabs. Show that retention in the preview and limit it to app-managed public assets.

For an existing Compose project, suggest affected services using the recorded build contexts and configured shared paths. Show which services will rebuild or be recreated and let the user confirm the selection for this deployment. Require a decision when a shared change makes service scope uncertain. Verify the merged Compose configuration, selected image identities, network and mount expectations, and readiness. Preserve persistent storage and scope the activation to the selected services. First-time Compose publishing must also validate the project name, service ports, proxy target, credentials, and ownership of any resources created for recovery.

Application updates can check database readiness and flag migration indicators. Plan database changes through a separate workflow with a verified database target, compatibility checks, a tested backup and recovery plan, and explicit approval. Application recovery restores files or images within the confirmed scope.

## Shared deployment engine

Extend [WebsiteManager](../src/application/websites/website-manager.ts), the [hosting adapters](../src/application/websites/adapters.ts), and [ProjectIO](../src/infrastructure/websites/project-io.ts). Have the [update wizard](../src/renderer/src/features/websites/Websites.tsx) and Files entry point submit typed jobs to the same engine.

- **Manifests.** Index normalized relative paths by SHA-256, size, permissions, and exclusion reason. Bind the plan to the server, confirmed target, baseline release, source manifest, selected services, and routing configuration. Verify both source and live state again before activation. Invalidate the preview when its approved scope changes.
- **Staging.** Reuse verified files from the previous release and transfer changed files into a new staging directory. Verify the assembled release. Check space, quotas, inodes, and write access on the release and backup filesystems, plus builder storage for Docker. Store backups, release files, and operation metadata in app-owned locations.
- **Locking and checkpoints.** Lock the canonical deployment target on the VPS and record durable job checkpoints with the previous release, intended release, and app-owned resources. Coordinate shared configuration changes across jobs. After a crash or disconnect, compare the checkpoint with observed runtime and routing state before deciding whether to resume, recover, or ask for help.
- **Verification.** Record baseline health before activation. After activation, verify the expected release identity and required routes at the origin and, when available, from an external vantage point. For static sites, check that the served page and required assets belong to the release. For Compose, verify selected services and configured application endpoints. For an intentional redirect, verify the destination and its expected release. Keep external connectivity and cache problems distinct from a broken application release.
- **Recovery.** Use ordered job states and dependencies to decide what can run. Give recovery of an affected live site priority over new deploy work. Use bounded retries for temporary failures and run a verification check after every automatic repair. Restore an update only when the active release, prior verified release, and compatibility conditions make it safe. For a failed first publish, undo changes owned by that job. Pause when ownership, runtime state, or recovery safety is uncertain.

## Progress and error messages

Show a shared progress view during preview and deployment. List the current step, completed steps, and the next step. Common labels include **Inspecting files**, **Saving the current version**, **Preparing the release**, **Checking configuration**, **Publishing**, and **Verifying the website**. Show byte or file counts when measured and a loading indicator while waiting for a check. Restore the view from the persisted job when the user returns to Files or Deployment history.

For a blocked or failed step, show the specific problem, the last verified live state, and the next action. Offer **Cancel** while staging can safely stop, **Retry** for repeatable steps, **Check again** for DNS or HTTPS, and **Open website** once verified. Keep redacted diagnostics behind **View details**. Reuse the [existing deployment progress events](../src/domain/websites/types.ts) for both entry points.

| Situation                     | Example progress message                                                                                             |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Transfer interrupted          | The upload stopped after 42 of 55 files were verified. The app will retry the remaining files.                       |
| Domain already in use         | This domain belongs to another website. Open that website to update it, or choose another domain.                    |
| DNS is pending                | The release is ready on the VPS. Update the DNS record shown below, then select Check again.                         |
| Previous release restored     | The new release failed the homepage check. VPS Manager restored and verified the previous release.                   |
| Connection lost at activation | The connection dropped while publishing. Reconnect so VPS Manager can check which release is live before continuing. |

## Failure coverage and release gates

Give each known issue a stable code, detection check, recovery or next action, and an expected progress outcome. Automatic recovery must recheck the failing condition. A condition outside app control should identify the affected resource and the action needed from the operator.

| Area                  | Cases to verify                                                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Target and access     | Wrong server or account, changed SSH key, denied credentials, invalid folder, active or shared root, unsupported hosting type.              |
| Build and paths       | Corrupt archives, invalid paths or links, size limits, missing Git files, missing or stale assets, skipped paths, permission-only edits.    |
| Scope and concurrency | Incomplete full build, unexpected deletions, file-to-folder conflicts, new files after preview, changed live state, duplicate jobs.         |
| Capacity and transfer | Disk, quota, inode, Docker storage or memory limits, interrupted transfer, mismatch after copying, denied staging access.                   |
| Build and runtime     | Unavailable builder, wrong project or service, missing context, dependency or platform failure, bad mount, wrong image, unready service.    |
| Routing and HTTPS     | Domain conflict, failed Nginx validation or reload, port conflict, wrong DNS or IPv6, TLS failure, accepted redirect, stale public content. |
| Data protection       | Protected data in the source or live root, unexpected migration, database readiness failure, incompatible application rollback.             |
| Recovery and UI       | Crash before or after activation, missing backup, partial activation, failed rollback, late regression, stale progress after reconnect.     |

Implement and test in this order.

1. **Harden preview and progress.** Fix silently skipped paths, incomplete manifest revalidation, hidden ZIP exclusions, permission-only changes, no-op deployment, path-type conflicts, and false-positive health checks. Share the job screen with the existing updater.
2. **Ship static Deploy here.** Add the Files action, publishing wizard, site registration, scoped Nginx changes, and first-publish recovery. Test safe rollback during the first switch and when a later update fails.
3. **Verify public readiness.** Add actionable DNS and HTTPS states. Verify live content, assets, and selected routes in addition to the origin response.
4. **Extend Compose.** Add per-deployment service selection for existing projects. Add first-time Compose publishing after isolated tests prove that it can provision and recover its own services and routing.

Keep existing website tests passing and add regression tests for both entry points. Run `npm run check` and the desktop end-to-end suite. Verify first publish, repeat update, transfer interruption, routing conflict, public readiness, and rollback on an isolated Ubuntu host with Nginx, two sites, and a Compose project with persistent data. Check that a user can leave the progress screen and resume from the same job without guessing what happened.
