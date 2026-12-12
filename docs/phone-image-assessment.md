# Native phone image checks

The [SIP workflow](../.github/workflows/sip-validation.yml) builds Linux/amd64 images for a local test call. The assessments apply to the configured [SIP service](../security/sip-image.vex.json) and [Asterisk PBX](../security/asterisk-image.vex.json) in that test. Carrier infrastructure, the Node phone worker and other uses of these images need separate review.

[CI](../scripts/ci-image-security.sh) compares the source, launch configuration, runtime files and package inventory with the reviewed build. If they change, CI fails and runs an unfiltered scan. When they match, Grype applies the service-specific OpenVEX file. Each file assesses 17 advisories. Other High or Critical findings still fail the build.

## SIP

The [SIP build](../infra/sip.Dockerfile) compiles LiveKit SIP 1.17.0 with Go 1.26.12, `x/net` 0.65.0 and Pion DTLS 3.1.16. The service links directly to libc, libopus, libopusfile and libsoxr. CI checks the executable, entrypoint, C and C++ runtimes, zlib, OpenSSL, PCRE2 and the package database.

The entrypoint blocks plaintext SIP on port 5060 inside the container and drops capabilities before launching the server. The service still needs access to its own SIP credentials and TLS key.

## Asterisk

[Asterisk 22.11.0](../infra/asterisk.Dockerfile) embeds build metadata in its executable and `func_version.so`. CI checks architecture, relevant imports and shared-library dependencies for these two files. It checks the names of all 304 modules, exact hashes of the other 303 modules and the runtime libraries, and the pinned source archive. The test PBX runs as UID 10001 without Linux capabilities.

## Locale and Perl advisories

The reviewed images contain only the `C.utf8` locale directory and no locale archive. Neither service accepts caller-supplied locale settings. CI rejects image overrides of the locale, catalog and Perl search paths.

- [CVE-2026-146837](https://security-tracker.debian.org/tracker/CVE-2026-146837) affects message catalogs. The service executables and modules inspected here do not import `catopen`.
- [CVE-2026-146838](https://security-tracker.debian.org/tracker/CVE-2026-146838) involves character conversion with CP1255 or CP1258. Asterisk’s libedit imports `wcrtomb`. Neither encoding is selected in these services.
- [CVE-2026-148636](https://security-tracker.debian.org/tracker/CVE-2026-148636) involves `CPAN::Meta::YAML`. The module was absent from both images and neither service processes CPAN metadata.

Reassess these conditions if you change the image, install locales or modules, or override its environment. Check the workflow artifact for the exact image IDs and package inventory.
