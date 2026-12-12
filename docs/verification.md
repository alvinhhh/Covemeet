# Release checks

Before upgrading, keep a copy of the previous images, the matching configuration and keys, and a [backup](backups.md). Run the tests on a separate host. The recovery test stops services in its own Compose project.

## Build and test

From a fresh checkout, use Node.js 24 and Docker Compose v2.24.4 or newer.

```sh
npm ci
npm run check
npm test
npm run build
node --test scripts/validation/shutdown.test.mjs
COVEMEET_CAPACITY_ACCEPTANCE=1 node --import tsx --test --test-concurrency=1 apps/api/test/capacity-admission.test.ts
```

The last command exercises the final seat and competing joins through the HTTP API. The default suite skips checks requiring a database, object store or explicit opt-in. Never point an integration test at your installation’s database.

## Before taking calls

| Check | Procedure | Passing result |
| --- | --- | --- |
| Startup and recovery | [Install and restore](../scripts/validation/README.md#production-install-and-recovery) | The API reports each outage, recovers without an API restart and restores a populated backup to fresh volumes. |
| Browser sessions | [Scheduling and rejoin](../scripts/validation/README.md#guest-rejoin-browser-regression) | The organizer opens a scheduled room, guests can reconnect, and ended rooms stay closed. |
| Live audio and video | [Two browsers through TURN](../scripts/validation/README.md#two-browser-synthetic-transport) | Both browsers exchange generated media, chat works and the call recovers after a disconnect. |
| Moderation | [Media controls](../scripts/validation/README.md) | Removed participants lose access, even when old cleanup work finishes after a new join. |
| Capacity | [Meeting, webinar and TURN/TLS profiles](capacity.md) | Every stream progresses. Ending the call stops media, closes signaling and prevents new joins and media grants within 15 seconds. |
| Optional recorder | [Recording and webinar tests](recording-test.md) | The host can decrypt the download with the emailed password, a revoked link fails, and private backstage audio and video stay out of the file. |
| Optional object storage | [S3-compatible storage test](recording-storage.md#private-s3-compatible-ciphertext-storage) | The test can store, verify and remove encrypted objects. |

After deploying, follow the [installation checks](deployment.md#install). Join from a second network and exercise both directions of a call, screen sharing, host moderation and rejoining. If telephone access, recording or email is enabled, test those integrations with the actual providers before inviting guests.

## GitHub Actions

[Checks](../.github/workflows/check.yml) runs on pull requests and pushes to `main`. It runs the workspace tests, checks admission races, tests mail quotas and PostgreSQL persistence, exercises audio and video through TURN in Chrome and Firefox, tests phone audio, and verifies the HTTPS deployment and recovery path. Use [Media validation](../.github/workflows/media-validation.yml) in Actions for the optional media and recording checks. Select `meeting` for TURN/TLS followed by a 100-person call, `webinar` for a presenter and up to 1,000 viewers, `recording` for a webinar with private backstage media and an ordinary meeting, or `all` to run the three jobs on separate Linux machines. The jobs retain measurements for seven days. Each run uses generated media and a temporary mail server.

The dependency job audits both npm lockfiles, including build tools, at moderate severity or higher. It exports a CycloneDX inventory of the installed root workspace. The [API and LiveKit scan](core-image-assessment.md) runs Grype against the built image IDs. CI also scans the patched production PostgreSQL, Redis and Caddy image IDs and fails on High or Critical findings. [Native SIP validation](../.github/workflows/sip-validation.yml) tests the optional local SIP path and checks the [SIP and Asterisk images](phone-image-assessment.md) on relevant pushes.

The workflows retain dependency and image reports for 14 days. Inspect the reports for the exact commit and image IDs. Scan any additional images you operate, including the recorder and alternate database or proxy builds. Recheck after each rebuild since upstream packages and advisory data can change. Exercise the [production upgrade and fresh-volume restore](../scripts/validation/README.md#production-install-and-recovery) with the exact image IDs, then complete the [host reboot checks](deployment.md#health-and-maintenance) before reopening the installation.
