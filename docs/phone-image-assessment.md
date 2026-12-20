# Native phone image checks

The [SIP workflow](../.github/workflows/sip-validation.yml) builds Linux/amd64 images for a local test call. The assessments apply to the configured [SIP service](../security/sip-image.vex.json) and [Asterisk PBX](../security/asterisk-image.vex.json) in that test. Carrier infrastructure, the Node phone worker and other uses of these images need separate review.

[CI](../scripts/ci-image-security.sh) compares the source, launch configuration, runtime files and package inventory with the reviewed build. If they change, CI fails and runs an unfiltered scan. When they match, Grype applies the service-specific OpenVEX file. Each file assesses 22 advisories. Other High or Critical findings still fail the build.

## SIP

The [SIP build](../infra/sip.Dockerfile) compiles LiveKit SIP 1.17.0 with Go 1.26.12, `x/net` 0.65.0 and Pion DTLS 3.1.16. The service links directly to libc, libopus, libopusfile and libsoxr. CI checks the executable, entrypoint, C and C++ runtimes, zlib, OpenSSL, PCRE2 and the package database.

The entrypoint blocks plaintext SIP on port 5060 inside the container and drops capabilities before launching the server. The service still needs access to its own SIP credentials and TLS key.

## Asterisk

[Asterisk 22.11.0](../infra/asterisk.Dockerfile) embeds build metadata in its executable and `func_version.so`. CI checks architecture, relevant imports and shared-library dependencies for these two files. It checks the names of all 304 modules, exact hashes of the other 303 modules and the runtime libraries, and the pinned source archive. The test PBX runs as UID 10001 without Linux capabilities.

## Package checks

Both images require `passwd` and `login.defs` version `1:4.17.5-0+deb13u1` or newer for [CVE-2026-150246](https://security-tracker.debian.org/tracker/CVE-2026-150246). CI compares the package database and the SQLite library against the reviewed hashes. It also lists the stopped container’s files and rejects an incomplete export, the SQLite shell or `Module/Load.pm`.

The following assessments apply only to the default test configuration.

- [CVE-2026-119586](https://security-tracker.debian.org/tracker/CVE-2026-119586) affects the SQLite shell’s recovery command. Neither image contains that shell.
- [CVE-2026-154739](https://security-tracker.debian.org/tracker/CVE-2026-154739) and [CVE-2026-154740](https://security-tracker.debian.org/tracker/CVE-2026-154740) involve FTS5 queries. The SIP service does not link to SQLite. Asterisk starts with an empty private database on tmpfs and uses its built-in key/value table. The inbound dialplan accepts no SQL. The SQLite call logging and configuration modules are disabled. Review these findings again before adding a database, importing data or changing the dialplan.

## Locale and Perl advisories

The reviewed images contain only the `C.utf8` locale directory and no locale archive. Neither service accepts caller-supplied locale settings. CI rejects image overrides of the locale, catalog and Perl search paths.

- [CVE-2026-146837](https://security-tracker.debian.org/tracker/CVE-2026-146837) affects message catalogs. The service executables and modules inspected here do not import `catopen`.
- [CVE-2026-146838](https://security-tracker.debian.org/tracker/CVE-2026-146838) involves character conversion with CP1255 or CP1258. Asterisk’s libedit imports `wcrtomb`. Neither encoding is selected in these services.
- [CVE-2026-151128](https://osv.dev/vulnerability/CVE-2026-151128) and [CVE-2026-151129](https://osv.dev/vulnerability/CVE-2026-151129) concern Perl’s `Module::Load`. Neither image contains that module or starts Perl in the call path.
- [CVE-2026-148636](https://security-tracker.debian.org/tracker/CVE-2026-148636) involves `CPAN::Meta::YAML`. The module was absent from both images and neither service processes CPAN metadata.

Reassess these conditions if you change the image, install locales or modules, or override its environment. Check the workflow artifact for the exact image IDs and package inventory.
