# Disposable recording test

This opt-in test runs the existing `scripts/validation/media-controls.mjs` against fresh self-hosted API, LiveKit, PostgreSQL, Redis, Mailpit, Caddy, and Egress containers. It publishes generated video, records it with Egress, and uses the verification code and password from Mailpit to download the MP4. It checks rejection of wrong passwords, revoked links and recording attempts after the host turns recording off. It also checks that raw files were removed and ciphertext has the encrypted recording header.

The fixture has no host ports, outbound internet access, real email recipients, cameras, microphones or speakers. It generates silent video by default. Egress runs Chrome with its sandbox enabled and uses the production container's `SYS_ADMIN` capability. This test uses internal HTTP. Use the separate browser and transport tests for TLS and TURN.

Use a local Docker socket with at least six CPUs and 6 GiB of memory available to Docker. Prefer eight CPUs and 8 GiB. A dedicated Linux test machine can run this check with four CPUs and 12 GiB when no other containers are running. Stop competing builds and run one media fixture at a time. Egress can use up to 4.5 CPUs and 4 GiB of memory, including 1 GiB of shared memory. See the [LiveKit requirements](https://docs.livekit.io/transport/self-hosting/egress/#requirements). All database, raw, and encrypted storage is volatile. Egress allows Chrome up to 45 seconds to start and keeps a two-second buffer for PulseAudio capture. The overall deadline is twelve minutes, followed by bounded diagnostics and cleanup (up to about two additional minutes).

Build or fetch reviewed images separately. The app and Egress images must use UID 1000, matching the production spool owner. Build the API and native test peer from the same revision. The runner verifies the application files and lockfile match before it starts. Use the repository's LiveKit and UID-1000 Egress builds (`infra/livekit.Dockerfile` and `infra/egress.Dockerfile`), plus the patched production PostgreSQL, Redis and Caddy builds below. Mailpit remains at 1.31.4. The Egress 1.15.0 build includes the rebuilt server and embedded room-composite templates, updated browser/runtime packages and LiveKit's GStreamer 1.24.13. Do not substitute an image that disables the Chrome sandbox.

Build the images from the repository root and resolve each one to a local image ID.

```sh
docker build -t covemeet:reviewed .
docker build --target media-generation-test -t covemeet:native-test .
docker build -f infra/livekit.Dockerfile -t covemeet-livekit:reviewed .
docker build -f infra/egress.Dockerfile -t covemeet-egress:reviewed .
docker build -f infra/postgres.Dockerfile -t covemeet-postgres:17.12-alpine3.24 .
docker build -f infra/redis.Dockerfile -t covemeet-redis:8.2.13-alpine3.22 .
docker pull axllent/mailpit:v1.31.4
docker build -f infra/caddy-local.Dockerfile -t covemeet-caddy:2.11.9 .
export RECORDING_TEST_RUNNER_IMAGE="$(docker image inspect --format '{{.Id}}' covemeet:native-test)"
export RECORDING_TEST_APP_IMAGE="$(docker image inspect --format '{{.Id}}' covemeet:reviewed)"
export RECORDING_TEST_LIVEKIT_IMAGE="$(docker image inspect --format '{{.Id}}' covemeet-livekit:reviewed)"
export RECORDING_TEST_EGRESS_IMAGE="$(docker image inspect --format '{{.Id}}' covemeet-egress:reviewed)"
export RECORDING_TEST_POSTGRES_IMAGE="$(docker image inspect --format '{{.Id}}' covemeet-postgres:17.12-alpine3.24)"
export RECORDING_TEST_REDIS_IMAGE="$(docker image inspect --format '{{.Id}}' covemeet-redis:8.2.13-alpine3.22)"
export RECORDING_TEST_MAILPIT_IMAGE="$(docker image inspect --format '{{.Id}}' axllent/mailpit:v1.31.4)"
export RECORDING_TEST_CADDY_IMAGE="$(docker image inspect --format '{{.Id}}' covemeet-caddy:2.11.9)"
node scripts/recording-test.mjs --execute-reviewed-fixture
```

For webinar stage/backstage content verification, install a reviewed local `ffmpeg` executable on the POSIX host and run the separate mode:

```sh
node scripts/recording-test.mjs --execute-reviewed-fixture --webinar
```

To check the recorded audio mix as well, use the following command.

```sh
node scripts/recording-test.mjs --execute-reviewed-fixture --webinar --audio
```

The two publishers send distinct synthetic tones. The verifier checks that both sources kept sending, then checks the audio received by a viewer and the decoded download without playback. It requires the stage tone in at least 80% of the 100 ms windows. It fails on a distinct backstage tone or strong energy at that frequency. Comparison with nearby frequencies separates quiet tones from clicks during packet gaps. A silent track cannot pass.

The decoded audio and video durations must agree within one second. If the capture is short or stutters, check host load and the Egress CPU and memory counters under `recorderResources` in `result.json` on cgroup v2 hosts.

Webinar mode selects `VALIDATION_WEBINAR_RECORDING` instead of the ordinary recording cycle. It uses `verify-webinar-recording.mjs` to decode every recorded video frame through a file descriptor, without playing the video. The check requires the stage color marker, rejects any private backstage marker, verifies the download receipt, and deletes its temporary plaintext file. Decoder threads and duration are bounded. The wrapper snapshots and hashes this verifier too.

All eight inputs must be `sha256:` local image IDs. The utility refuses remote Docker endpoints and does not build or pull images. Running it without the opt-in flag only prints setup instructions. It ignores application configuration inherited from the shell and never reads the installation's `.env`.

Each invocation owns a random Compose project and a private `runtime/recording-test-*` directory. It snapshots the media-controls script and records its SHA-256. Fresh credentials and the test-only encryption key are generated for that invocation. Mail goes only to its disposable Mailpit inbox, using `example.test` addresses. Generated secrets and media tokens are scrubbed from retained logs.

Results go to `test-results/recording/<project>/`: `result.json`, `media-controls.json`, `storage.json`, and `execution.log`. The ordinary mode checks the download in memory. Webinar mode briefly saves a mode-0600 synthetic MP4 in the private result directory for decoding, then deletes it. After containers stop, a fallback removes only owned private regular files with the fixture's exact webinar filename pattern, refusing links or changed ownership. Unconfirmed plaintext cleanup fails the result. Successful runs retain no raw recording or decrypted download. Success also requires native media cleanup and verification that the exact project's containers, networks, and volumes are absent. Runtime credentials are deleted only after resource cleanup is confirmed. Keep these private artifacts out of Git.

If cleanup cannot be confirmed, the command fails and keeps the private runtime directory with `owner.json` and `fixture.env`. Read its exact project name before recovery; do not use prune or remove another project. From the repository root, recover only that project:

```sh
docker compose --project-name EXACT_PROJECT --env-file EXACT_RUNTIME/fixture.env -f infra/compose.recording-test.yaml down --volumes --remove-orphans --timeout 15
```

Confirm that container, network, and volume listings filtered by `label=com.docker.compose.project=EXACT_PROJECT` are empty before deleting that invocation's private runtime directory. A failed recording or incomplete cleanup remains a failed result; cleanup does not establish that the test passed.
