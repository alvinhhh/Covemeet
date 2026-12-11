# Core image vulnerability assessment

## Current image

The [CI check](../scripts/ci-image-security.sh) requires Linux/amd64, the unprivileged `node` user, the API entrypoint, reviewed application sources and exact hashes of Node, libc, libstdc++ and zlib before applying the [18 OpenVEX statements](../security/core-image.vex.json). The Node 24.22.1 binary must match `e32e2d16081cf644f88392934288086e7662529d0d43277c34f7aad2207cfafb`. A mismatch runs the scan without those exceptions.

Scheduling uses the existing database, password hashing and session APIs. Readiness adds a bounded HTTP request to the configured meeting server and a database probe. The updated JavaScript dependency locks and these changes introduce no new native imports or process execution in the API. The source binding covers the server, packages, tests, build recipe and dependency locks. External backup tools and the phone fixture run outside that service.

## Original assessment

This assessment covers the Linux/amd64 core API image built from source revision `74dd2795b0d818e47b8b748d748d17ff13f0cfa0`. The inspected image ID is `sha256:2829a6c6369a6466529a1ceaf629140f081c64e571444871fd13ea988971f86f`. Its configured user is `node`; its command starts `apps/api/dist/index.js`. It is not an assessment of the phone worker, Egress, a shell session in the image, or arbitrary future native modules.

Source revision `dba5ee2c2a90ca3b925936d5a56da0c502cb14d2` adds a state-polling cache and focused tests. It changes no imports, native dependencies, Dockerfile, package lock, user, or entrypoint, and introduces no calls to the affected native paths or privileged tools listed below. Its reviewed source fingerprint is `17c22233aff38accd170c672e725f7e0ae3faba85d9e599a4da1ffa7315856d4`. CI applies these decisions to an image built from that source only if the exact runtime binaries and image configuration below also match; the prior image ID is the native inspection corpus, not an assertion about the new image ID.

The room-scoped mute-all and camera-consent update uses the existing moderation, media fencing and store paths. It adds no imports of native modules or process-execution APIs and changes no dependencies, Docker configuration or entrypoint. The reviewed API/package source fingerprint is `b714a6832db0dabb1ae2801d135c821cd61b72dd8289829ba44c7563fa9cd140`; CI still requires the same runtime binary hashes and image configuration before applying these decisions.

The four relevant inspected binaries have these SHA-256 hashes:

| File | SHA-256 |
| --- | --- |
| `/usr/local/bin/node` | `7fde7b8afa198da66257f42ee2001d874c7355631e6d1579a5fb5ef1f246df4c` |
| `libc.so.6` | `9792e3cbb541c8f44c7acf5f14f4022ea62998ecc787d326bed4d8b6547dfd92` |
| `libstdc++.so.6` | `972bb2a18b71140dab0240f8a1f68ab3fb1d56bcd4c4f824a91b70888faf5a00` |
| `libz.so.1` | `85590dd58edf5445e18bc7193e5ebc01ac5841f1ae187e97705a662e90c6421e` |

The original review recorded 14 `not_affected` decisions for the configured service. Four later statements cover locale catalogs and SQLite interfaces unused by the API. The decisions describe which code paths the service uses. They do not indicate that the packages have been patched.

| Advisory | Affected path and evidence in this image | Decision |
| --- | --- | --- |
| [CVE-2026-95619](https://security-tracker.debian.org/tracker/CVE-2026-95619) | The [GCC fix](https://github.com/gcc-mirror/gcc/commit/59d235ffa5a69231eb42e5290d52dc8c90d28b7a) excludes the `posix_memalign` implementation. Disassembly of this exact `libstdc++` aligned-new function passes the original size to `posix_memalign`; the affected rounding branch is absent. | Vulnerable code not present in the inspected function. |
| [CVE-2026-102010](https://security-tracker.debian.org/tracker/CVE-2026-102010) | The [GCC patch](https://github.com/gcc-mirror/gcc/commit/aaa8351f4d2e636f9680a1f0a8ebc2f0a60611e6) concerns a compiled GNU PBDS `binary_heap_tag::erase_if` instantiation. The installed LiveKit RTC add-on includes opaque WebRTC code, but only the separate phone worker imports that add-on. The core API imports `livekit-server-sdk`; its other loaded native source does not use PBDS. | Affected path is not loaded by the core entrypoint. Phone applicability remains unresolved. |
| [CVE-2026-85091](https://security-tracker.debian.org/tracker/CVE-2026-85091) | Debian's packaged `libz` lacks the described `gz_vacate` path. The exact Node executable **does** embed affected [zlib file-writer code](https://raw.githubusercontent.com/nodejs/node/v24.21.0/deps/zlib/gzwrite.c). Full executable call references, loaded native add-on imports, and [Node's compression binding](https://raw.githubusercontent.com/nodejs/node/v24.21.0/src/node_zlib.cc) show no configured call to `gzwrite`, `gzprintf`, or `gzvprintf`; ordinary GZIP uses `deflateInit2`. | Affected code is present but outside the configured call path. Reassess on a Node/native-module change. |
| [CVE-2026-5435](https://security-tracker.debian.org/tracker/CVE-2026-5435) | The affected deprecated resolver debug printers are absent from exact Node and loaded add-on imports, relocations, and target-name strings. Node's DNS path uses c-ares, not those printers. | Affected path is not called by this service. |
| [CVE-2026-19499](https://security-tracker.debian.org/tracker/CVE-2026-19499) | The exact libc monetary formatter helper is reached only through `strfmon`/`strfmon_l`; Node and the loaded add-ons have no import, relocation, or target-name string for those wrappers. | Affected path is not called by this service. |

The remaining findings concern installed tools or privileged APIs that the core API does not invoke:

| Advisories | Required path absent from core operation |
| --- | --- |
| CVE-2026-76642, CVE-2026-78408, CVE-2026-78409, CVE-2026-78410 | Privileged `mount` or `nsenter` actions, authorized fstab entries, and namespace/cgroup access. |
| CVE-2026-54369, CVE-2026-54370 | Privileged `libacl` pathname operations or recursive ACL CLI use. The API uses Node file operations. |
| CVE-2025-69720 | `infocmp` parsing a terminal description. |
| CVE-2026-82560, CVE-2026-9538 | Perl `Pod::Text` or `Archive::Tar` execution on supplied content. |

The core service has no `child_process`, dynamic module loading, or calls to these CLIs in the reviewed API/packages source. Its production container configuration runs without additional Linux capabilities or privilege escalation. This assessment does not cover an attacker who already has arbitrary code execution inside the container.

CI scans the built image with Grype 0.120.1 at the existing High threshold. [Grype's OpenVEX support](https://oss.anchore.com/docs/guides/vulnerability/filter-results/) moves matching decisions into `ignoredMatches`; unmatched findings remain in `matches` and still fail the job. The VEX names the local `covemeet-core:generation-test` tag because locally built images lack a registry manifest digest. Before passing the VEX file, `scripts/ci-image-security.sh` checks the source-file manifest, image architecture/user/command, and all four binary hashes above. A mismatch runs an unfiltered scan and fails pending reassessment. The tag alone is not a security identity.

The default Docker target remains the API runtime. CI separately builds the `media-generation-test` target as `covemeet-core:media-generation-test`, adding the complete pruned phone workspace for the delayed-media fixture. The fixture runner requires both exact image digests and verifies that the API filesystem layers are the fixture image's unchanged base, followed by one added layer. `image-relationship.json` records both identities and their layers; the functional report identifies the fixture image. The core vulnerability scan continues to assess the default API image, and its VEX decisions do not cover the fixture process or its native RTC imports.
