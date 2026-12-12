# Deployment

## Single-server installation

Use a fresh checkout on a Linux host with Docker Engine, Compose v2.24.4 or newer, Node.js 22.12 or newer, and OpenSSL 3. The stack runs one API, one LiveKit server, PostgreSQL, Redis and Caddy. Plan downtime for host upgrades. Use the [local HTTPS guide](local-https.md) for a test installation on your laptop.

### DNS and ports

Point the meeting name at the server's public IPv4 address. To put the Control Panel on a separate domain, point a second name at the same server and pass `--portal https://control.example.org` during setup. Leave it out to use one name. Publish an IPv6 record only if that path also works.

| Destination | Ports | Purpose |
| --- | --- | --- |
| Web and media address | TCP 80 and 443, UDP 443 | Certificate issuance, HTTPS, WebSockets and HTTP/3 |
| Web and media address | UDP 7882, TCP 7881 | Direct meeting media and TCP fallback |
| Web and media address with TURN | UDP 3478 | TURN/UDP |
| Second address with TURN | TCP 443 | TURN/TLS |

Forward the same ports through any NAT. Keep the raw LiveKit listener (7880), database (5432), Redis (6379) and API (4100) private. Verify the published ports at the perimeter as well as on the host.

### Install

Replace the example domain and address. Use the public address clients can reach for `--media-ip`. Run from the repository root.

```sh
git clone https://github.com/alvinhhh/Covemeet.git
cd Covemeet
node scripts/bootstrap.mjs --production --site https://meet.example.org --media-ip 203.0.113.12
```

The script creates a private `.env`, a LiveKit configuration and a PostgreSQL certificate valid for two years. Use regular files for `.env` and generated configuration, and real directories under `runtime`. Bootstrap rejects symbolic links in these paths and hard links for `.env` before changing their contents or permissions. Keep an encrypted copy of `.env` separate from your backups. The `CREATION_KEY` lets operators create and recover meetings and change branding. Anyone with Docker administrator access can read the service credentials.

Use this shell function for the remaining commands. Include the same Compose files on every start, stop and upgrade.

```sh
covemeet_compose() {
  docker compose --env-file .env -f infra/compose.production.yaml -f infra/compose.edge.yaml "$@"
}
covemeet_compose config --quiet
covemeet_compose build app livekit postgres redis edge
covemeet_compose up -d --no-build --pull never --wait
covemeet_compose ps
curl --fail --show-error https://meet.example.org/api/ready
```

Allow time for Caddy to issue the first certificate. If HTTPS fails, check DNS, the firewall and `covemeet_compose logs --tail=50 edge`. Open the Control Panel and start a meeting with the creation key. Join from a different network, exchange camera video and audio, then test screen sharing and rejoining. A passing readiness check alone cannot verify client connectivity.

To change settings, edit `.env`, run `node scripts/bootstrap.mjs --production` and recreate the affected containers after draining meetings. Bootstrap replaces the complete LiveKit file atomically; an existing file bind mount retains the previous file until its container is recreated. Use `covemeet_compose up -d --no-deps --force-recreate livekit` after rerendering LiveKit configuration. Run bootstrap on the host checkout; a generated file mounted directly into the bootstrap process cannot be replaced atomically. If you change domains, also update `CADDY_SITES` with the meeting origin first and the optional portal origin second, separated by a space inside double quotes. If the default ingress subnet conflicts with an existing network, set `EDGE_PREFIX` to an unused private prefix such as `172.29.240`. The app trusts only Caddy at the second address in that /29 subnet.

### Restricted networks

For clients that can only reach TCP 443, add a second local address and a separate DNS name for TURN/TLS. Supply a trusted full certificate chain and matching private key. Start with these entries in `.env` and replace the addresses with local interface addresses. On a NAT host, forward the two public IPs separately.

```dotenv
EDGE_BIND_IP=192.0.2.10
TURN_BIND_IP=192.0.2.11
TURN_DOMAIN=turn.example.org
TURN_CERT_FILE=/etc/covemeet/turn/fullchain.pem
TURN_KEY_FILE=/etc/covemeet/turn/privkey.pem
```

Run `node scripts/bootstrap.mjs --production`. Add `-f infra/compose.turn.yaml` before `"$@"` in the shell function. Validate with `covemeet_compose config --quiet` and start with the same `up` command. Renew the certificate before expiry and recreate LiveKit after renewal. Test a real client with direct media blocked. Check that the selected ICE candidate uses the relay and that both sides receive media. If the server is behind NAT, verify it can reach its own advertised media address.

LiveKit advertises UDP on the [media node IP and TLS on the TURN hostname](https://github.com/livekit/livekit/blob/8d11efdfcd4220092b6ac7b8a21af28526da5a6b/pkg/service/roommanager.go#L980-L1001). See [LiveKit deployment](https://docs.livekit.io/transport/self-hosting/deployment/) and [firewall ports](https://docs.livekit.io/transport/self-hosting/ports-firewall/).

### Existing reverse proxy

If you already run a proxy on this host, remove `-f infra/compose.edge.yaml` from the shell function and build with `covemeet_compose build app livekit postgres redis`. Use the same `up` command.

Route HTTPS and WebSocket upgrades to `127.0.0.1:4100`, including `/rtc`. Block `/api/internal/*`, replace incoming forwarding headers and set `TRUST_PROXY` to the exact source address the API sees. Incorrect proxy trust breaks IP limits and meeting bans. Keep capability URLs, cookies, passwords and request bodies out of logs. See the [Caddy configuration](../infra/Caddyfile.example).

### Health and maintenance

- `/api/health` reports API liveness. `/api/ready` returns 200 when the database and authenticated meeting service respond, or 503 with the unavailable dependency. Watch join failures, packet loss, resource use, recording spool space and backup age separately.
- Fresh installations give the app a non-superuser database role. Initializers only run on an empty volume. Migrate older installations through a [backup and restore](backups.md) into a separate project. Verify the restored data and keep the original volumes until cutover succeeds.
- Keep a rollback copy of the previous source, images, configuration and a matching data snapshot. Drain meetings, stop the API and recorder, back up, then rebuild and start. Never run `down -v` on persistent data you need to keep.
- The first start after upgrading builds indexes for meeting cleanup and recording delivery. PostgreSQL blocks meeting writes during the build. For a large history, time this step on a restored copy before scheduling downtime.
- Before a planned host reboot, drain meetings, finish recordings, stop the API and recorder, and take a backup. After Docker starts again, run `covemeet_compose up -d --no-build --pull never --wait` with the same enabled profiles (`--profile egress` for recording). Check `covemeet_compose ps` and `/api/ready`, then make a test call before reopening.
- Check the database certificate expiry with `openssl x509 -in runtime/postgres-tls/server.crt -noout -enddate`. To renew the generated pair, stop the stack without removing volumes, move the old `runtime/postgres-tls` directory to private storage, rerun bootstrap with `--production`, then recreate the database and app. Verify readiness before reopening. For operator-issued certificates, set all three `POSTGRES_TLS_*` paths in `.env`. The leaf certificate needs a DNS name of `postgres` and the key must stay private.
- Validate capacity on your hardware with your intended camera count, network mix and recording load. Start with a low participant limit and raise it after testing. The optional phone gateway has a [separate setup](phone-sip-design.md).

### Optional recording

Budget [at least four CPUs and 4 GB of memory for Egress](https://docs.livekit.io/transport/self-hosting/egress/#requirements) in addition to the meeting services and space for the recording spool. Under load, check playback and compare audio and video duration on a downloaded recording.

Leave `RECORDING_ENABLED=false` unless you operate a recorder. Configure SMTP with a verified sender and TLS, set `RECORDING_ENABLED=true` and configure [key ownership and storage](recording-storage.md). The Egress profile needs `SYS_ADMIN` for its browser sandbox. Review that privilege on a dedicated machine before enabling the profile. The shared raw spool is a 4 GiB tmpfs. Use disabled or encrypted swap, budget for worker memory as well as scratch space, and drain recording jobs before stopping services.

Run the [recording test](recording-test.md) with the images you plan to deploy. Leave CPU headroom for Egress to launch Chrome and encode 720p video at 24 fps. If startup times out, check CPU, memory and recorder logs before retrying. Wait for a failed or completed state before starting another capture.

```sh
covemeet_compose --profile egress build egress
covemeet_compose --profile egress up -d --no-build --pull never --wait
```

Opt a test meeting into recording and verify the host email. Record, stop, download and revoke a sample before using real data. The password controls the download, which produces a normal MP4. The link lasts 24 hours and requires the host session. Encrypted recordings have a separate seven-day retention period.

## Local development

The default Compose file runs PostgreSQL, Redis, and LiveKit. The API and browser application run on the development host. All published ports bind to `127.0.0.1`. Redis has no published port. LiveKit port 7880 is exposed only to the local host because the API needs to reach it.

```sh
node scripts/bootstrap.mjs
docker compose --profile mail up -d
npm ci
npm run dev
```

Do not change the dev bindings to `0.0.0.0` to invite remote users. The local raw-signaling shortcut would bypass the application admission gateway if it were exposed. Use a deployment with the private signaling boundary intact.

| Configuration                            | Meaning                                                                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `EDITION`                                | `self-hosted` permits custom meeting codes; `hosted` requires generated codes and the creation key.                                  |
| `SITE_ORIGIN`                            | Exact browser origin; use `http://localhost:5173` for development and an HTTPS origin externally.                                    |
| `PORTAL_ORIGIN`                          | Optional separate self-hosted portal origin. Omit it for a single-origin installation.                                               |
| `SESSION_SECRET`                         | Random secret for session-related cryptography. Rotating it may invalidate active sessions.                                          |
| `CREATION_KEY`                           | Operator credential for meeting creation, schedule recovery and branding. Keep it private.                                            |
| `MEETING_PARTICIPANT_LIMIT`              | Self-hosted total meeting seats, including the host and waiting guests; defaults to 100, maximum 1,000.                              |
| `WEBINAR_PARTICIPANT_LIMIT`              | Self-hosted total webinar seats; defaults to 1,010, with at most 1,000 viewers and ten stage members.                                |
| `MEETING_DURATION_SECONDS`               | Self-hosted session length from first host entry; 0 is unlimited, otherwise up to 86,400 seconds.                                    |
| `FREE_MAX_ACTIVE_ROOMS`                  | Hosted Free rooms running or awaiting media cleanup across the installation; defaults to 1. Increase only after load and cost tests. |
| `LIVEKIT_URL`                            | Private API/signaling destination: localhost in development, `http://livekit:7880` inside Compose.                                   |
| `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` | Server-only credentials shared with LiveKit/Egress.                                                                                  |
| `LIVEKIT_NODE_IP`                        | IP advertised for media candidates. Local setup uses `127.0.0.1`.                                                                    |
| `RECORDING_KEK`                          | Base64 encoding of a 32-byte operator-owned recording wrapping key.                                                                  |
| `RECORDING_ENABLED`                      | Global opt-in; defaults to `false`. Each meeting also controls permission.                                                           |
| `RECORDING_DIR`                          | API-visible recording root, containing `raw/` and `encrypted/`.                                                                      |
| `EGRESS_FILE_ROOT`                       | Same directory as Egress sees it; `/recordings` in Compose.                                                                          |
| `SMTP_*`                                 | Test capture or real SMTP provider configuration.                                                                                    |
| `DATABASE_URL` / `DATABASE_CA_FILE`      | PostgreSQL connection and optional trusted CA file. Production verifies TLS and the server hostname.                                 |

The script uses atomic exclusive creation for `.env`, generates secrets with the operating system random generator, and gives runtime directories mode `0700` and secret files mode `0600`. It never prints credentials. Existing `.env` values are preserved. Keep an encrypted backup of the recording key separately from database and recording backups; losing it makes existing recordings unrecoverable. The recording package now includes a local keyring, AWS KMS adapter, operator-driven metadata rewrap and private S3-compatible ciphertext storage. See [recording storage configuration and limitations](recording-storage.md); real cloud IAM/KMS behavior and key-loss/restore drills remain separate deployment gates.

## Recording development

```sh
docker compose --profile mail --profile egress up -d
```

After confirming Egress is healthy, set `RECORDING_ENABLED=true` in `.env` and restart the API. Enable recording for an isolated test meeting, verify the host email using the message in Mailpit, then start and stop a silent synthetic video recording. Generate a download link, obtain its separate password from Mailpit, and test successful download, an incorrect password, expiration, and revocation. Enabling the profile alone does not enable recording in the product.

The worker writes `/recordings/raw/<id>.mp4`. The API commits encrypted metadata, removes the raw spool, and only then makes the recording available. Restart recovery completes pending cleanup without requiring a raw file that may already have been removed. The `infra/egress.Dockerfile` builds the Egress 1.15.0 server with pinned room-composite templates and updated Go dependencies, then adds it to the official runtime with refreshed system packages and Chrome. It preserves LiveKit's GStreamer build and remaps Egress's account and home ownership to the host UID/GID produced by bootstrap. The production profile fixes both API and recorder to UID/GID 1000. This lets both access the same `0700` spool without opening it to other users. An encrypted development disk is required when testing this spool; use synthetic media. A raw spool file is plaintext until finalized. A crash can leave an unfinished file, so test cleanup and retention before using real recordings.

If starting a recorder fails after the remote job starts, the API attempts to stop it before writing recovery state. A missing job ID is recovered by matching both room and exact output path against Egress. Failed stop/list/database operations remain pending for retry and block a second recording. If the remote job cannot be found, or multiple jobs match, an operator must investigate the Egress state and spool; the API does not silently declare the recording failed or expose uncertain output. Alert on prolonged `starting`, `stopping`, or `encrypting` states.

The production template places raw spools in a bounded shared memory filesystem and stores only the encrypted result on the persistent recording volume. Memory-backed files can still reach swap: disable swap or use encrypted swap on that host. Size and alert on scratch usage, handle full storage, and isolate recording workers. This pinned Egress configuration grants `SYS_ADMIN` for Chrome sandboxing; it must run on a dedicated worker boundary before external deployment. Revisit the upstream sandbox requirements when upgrading. [LiveKit Egress deployment guidance](https://docs.livekit.io/transport/self-hosting/egress/)

The emailed password gates the application download. It is not the storage encryption key. A successful download decrypts to an ordinary MP4; the recipient must protect that file. Link expiry is 24 hours and does not itself delete the stored recording. The current service schedules stored-recording cleanup after seven days; prove that cleanup, failed-file cleanup, and backup expiry work before relying on the retention policy.

Issuing a link emails its password automatically to the verified host. The link is `/download/<meeting-code>#<token>`: the browser fragment is not sent in the initial HTTP request. The page submits token and password in the download request body after the server checks the matching host session, and the server searches only that meeting. Issuing a link extends the existing host session through the link expiry. This first version therefore requires the host's existing browser session; forwarding the link and password does not grant another browser host authority. Host account recovery and cross-device access remain future work. Do not log download request bodies.

## Dependency pins

Build the application and meeting server from the same revision. Review dependency changes before each upgrade.

| Component  | Pin                     | Source                                                             |
| ---------- | ----------------------- | ------------------------------------------------------------------ |
| Node.js    | `24.24.0-alpine` | [Official image](https://hub.docker.com/_/node)                    |
| PostgreSQL | `covemeet-postgres:17.12-alpine3.24` | [Production build](../infra/postgres.Dockerfile) |
| Redis      | `covemeet-redis:8.2.13-alpine3.22` | [Production build](../infra/redis.Dockerfile) |
| Caddy      | `covemeet-caddy:2.11.9` | [Production and local HTTPS build](../infra/caddy-local.Dockerfile) |
| LiveKit    | `v1.13.7`               | [Release](https://github.com/livekit/livekit/releases/tag/v1.13.7) |
| Egress     | `v1.15.0`               | [Composite recording build](../infra/egress.Dockerfile) |
| Mailpit    | `v1.31.4`               | [Release](https://github.com/axllent/mailpit/releases/tag/v1.31.4) |

The core repository is public under Apache-2.0; the proprietary hosted repository remains private. Check dependency obligations for packaged releases: Redis 8 has a choice of licenses that must be reviewed for the distribution and hosting model. [Redis licensing](https://redis.io/legal/licenses/)

The meeting-server image is built from `infra/livekit.Dockerfile`: LiveKit 1.13.7 rebuilt with Go 1.26.12, `golang.org/x/net` 0.65.0, Pion DTLS 3.1.16 and OpenTelemetry 1.48.0. Its static runtime includes certificate roots and timezone data without a shell or shared libraries. Build it with the other Compose services; the CI media and phone tests use the same recipe.

Production builds PostgreSQL, Redis and Caddy from the repository recipes instead of pulling their upstream runtime images. The database and Redis recipes update BusyBox; Caddy is rebuilt with the pinned Go dependencies. Rebuild and scan all three when upgrading, and test the retained previous image IDs with the [production recovery fixture](../scripts/validation/README.md#production-install-and-recovery).
