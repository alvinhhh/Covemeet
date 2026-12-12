# API image checks

The [Dockerfile](../Dockerfile) builds the API on the pinned Node.js 24.24.0 Alpine image. Only the API, mail and recording workspaces install production dependencies in the final image. The server runs as the unprivileged `node` user. It starts directly with Node and has no shell, npm, package manager or native WebRTC test peer.

[CI](../scripts/ci-image-security.sh) verifies the Linux/amd64 release command, application input digest and SHA-256 hashes of Node, musl, and the C++ and GCC runtimes. It scans the resulting API and LiveKit images with Grype, without applying vulnerability exceptions to either image. Missing reports, changed fingerprints, scanner errors and High or Critical findings fail the job.

The [offline backup tool](backups.md) reads and writes flat ustar archives using Node. Preflight and extraction use the same [parser](../scripts/recording-archive.mjs). It checks archive names, file types, sizes, duplicate entries, header checksums and archive boundaries before extraction. It refuses populated targets and extracts without a network or Linux capabilities. Keep the backup and its checksum file together in trusted offline storage. The checksums detect damage but an attacker able to replace both can forge them.

## Native media tests

The LiveKit test peer has Linux glibc bindings. The `media-generation-test` build target copies the complete application from the release target and adds those dependencies and the phone adapter in a separate Debian test environment. Before connecting either peer, [the verifier](../scripts/validation/application-image.mjs) hashes the built API, browser assets, shared packages, manifests and lockfile in both containers, checks the runtime user, and loads the native dependencies offline. This checks the application build across the two environments. [The browser test](../scripts/validation/README.md) runs directly against the production API image.

## Updating the pin

Review package and base image changes together. Build the Linux/amd64 image, inspect the executable paths in `core_runtime_ready` and validate the version, user, command, dependency loading and backup round trip before updating the recorded hashes. Run the full unfiltered scan again. Historical Debian assessments apply only to the versions in the corresponding Git revisions.
