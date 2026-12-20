# Test meeting capacity

Use these tests on a separate machine before picking a room size. They run the self-hosted API, PostgreSQL, Redis, LiveKit and generated clients together. Each run creates its own internal Docker network and temporary storage. It publishes no ports, uses no devices and plays no audio.

| Profile | Publishers | Receivers at the last step | What to look for |
| --- | ---: | ---: | --- |
| `turn-tls` | 1 | 2 | Both receivers use TURN over TLS on TCP 443 with a temporary test CA. |
| `meeting` | 9 | 91 | Each receiver gets all nine videos and audio tracks. |
| `webinar` | 1 | 1,000 | Each viewer gets the presenter’s video and audio. |

Publishers send a 320×180 VP8 video at 15 fps and a mono Opus track. Only receivers subscribe. The production and capacity configurations both batch up to 1,024 UDP writes, with a 2 ms flush interval. The clients join through the API and signaling gateway, then assemble media samples without decoding or rendering them. The run checks the room roster, DTLS state and each expected stream. Packet, byte and sample counts must all advance in each half of every observation window. The worker timestamps each snapshot on its monotonic clock before sending the result. The final window lasts at least 30 seconds.

## Run a profile

Use a non-root account on Linux or macOS with a local Docker Unix socket, Linux containers on cgroup v2, at least 6 CPUs (8 for the webinar), 8 GB of Docker memory and 8 GiB free in Docker storage. The [manual Linux workflow](../.github/workflows/media-validation.yml) can also run on a dedicated four-CPU machine with 12 GiB when no other containers are running. The media, timing and cleanup checks are the same.

Install Node.js 22.12+, Go 1.26+, FFmpeg with libvpx and libopus, and OpenSSL 3. The first build downloads Go modules. Stop competing builds before measuring.

From the repository root, prepare the images once.

```sh
docker build -t covemeet:reviewed .
docker build -f infra/livekit.Dockerfile -t covemeet-livekit:reviewed .
docker build -f infra/postgres.Dockerfile -t covemeet-postgres:17.12-alpine3.24 .
docker build -f infra/redis.Dockerfile -t covemeet-redis:8.2.13-alpine3.22 .
export COVEMEET_APP_IMAGE="$(docker image inspect --format '{{.Id}}' covemeet:reviewed)"
export COVEMEET_LIVEKIT_IMAGE="$(docker image inspect --format '{{.Id}}' covemeet-livekit:reviewed)"
export COVEMEET_POSTGRES_IMAGE="$(docker image inspect --format '{{.Id}}' covemeet-postgres:17.12-alpine3.24)"
export COVEMEET_REDIS_IMAGE="$(docker image inspect --format '{{.Id}}' covemeet-redis:8.2.13-alpine3.22)"
```

Run one profile at a time. Start with the relay test. Review the result before starting a larger run.

```sh
node scripts/capacity-test.mjs --execute-reviewed-fixture turn-tls
node scripts/capacity-test.mjs --execute-reviewed-fixture meeting
node scripts/capacity-test.mjs --execute-reviewed-fixture webinar
```

The meeting grows through 2, 10, 25, 50 and 100 people. The webinar starts with a presenter and one viewer, then reaches 10, 25, 50, 100, 250, 500, 750 and 1,000 viewers. Allow up to 20 minutes for the webinar plus setup and cleanup. The runner limits admissions as the audience grows and lets large cohorts settle for three seconds before sampling.

At peak load each client fetches room state seven times per 15-second window. The runner staggers requests over two seconds and keeps at most 16 in flight. It checks session identity, attendee counts and audience privacy. See `statePoll` for each round’s timings.

The test fails if any audio or video stream delivers less than 90% of its source rate in either half of a measurement. The receiver allows five packets (100 ms) for audio reordering and counts missing packets as gaps. That means at least 13.5 video frames and 45 complete 20 ms audio samples per second. The 95th percentile response time for each poll round must stay below two seconds and the round must finish within one second of its scheduled end.

## Read the result

Each run prints its directory under `test-results/capacity/`.

- `summary.json` records the image IDs, service resource samples, last successful step and cleanup. Require a successful exit, `status: passed`, the final peer count and all three cleanup flags.
- `report.json` includes stream counts, minimum samples per stream, packet gaps, database writes and worker resource use. Each step also has raw counter snapshots. Gaps can include late or out-of-order packets.
- `summary.json` also counts sampled LiveKit queue overflows and packet buffer misses in the last 512 log lines. A positive count indicates a forwarding backlog. The counts are warnings, not packet totals. A null result means logs were unavailable.
- On a failed media check, look in `residualStage.mediaDiagnostics`. Compare the sample requests (`provided`), LiveKit’s RTCP receiver reports (`sfuDelivery`) and the rates seen by subscribers. The RTCP estimate uses its own reporting interval and is unavailable if the reports are stale or missing.
- If the client process exits early, check `residualStage.workerExit` for the exit code, signal and failure category. The report omits raw stderr because it can contain session information.
- `hostEnd` measures closure after the last observation. The API must immediately reject new joins and media grants. A pending response gives the server the rest of the 15-second window to finish cleanup. Signaling must close, both the host and PostgreSQL must report completion, and LiveKit must report no room before the fixture disconnects any clients. Receivers must then observe a full second without another audio or video packet within the same deadline. `roomDeletions` records each LiveKit response category and duration.
- A stop can mean that the test machine ran out of headroom. Inspect `stop`, `error` and the last stage before drawing conclusions. The API and generated clients share a CPU and memory budget. The runner stops on sustained CPU saturation, high memory use, rapid projected growth or a database directory reaching 3.5 GiB.
- If cleanup fails, inspect the matching Docker resources by their exact run label. Remove only the resources for the failed run. Keep the reports private.

For a deployment, repeat a representative call from separate networks and devices. Test the actual camera count, screen sharing, recording, call duration and relay traffic you expect. The isolated profiles leave out browser decoding, public DNS, WAN bandwidth and mixed workloads.
