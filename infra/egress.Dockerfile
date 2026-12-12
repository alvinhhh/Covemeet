FROM golang:1.26.12-trixie@sha256:d4ca7b1da911392371dfaa6475e733b7a6426da36ab8d28ccc7b0899c8191cf9 AS toolchain
FROM livekit/egress-templates:sha-19e0a7e@sha256:21588b56bbe8e88c5f601b5d29e783c4d4cf264eb0a87439ed15f8366ec66935 AS template
# CGO links against the target architecture's matching GStreamer libraries.
FROM livekit/gstreamer:1.24.13-dev@sha256:af6340618642b448f8dedcd5bf5d81c8ecd7392c4bbc33ec5052c7ec7a57b81b AS builder
ARG TARGETARCH
COPY --from=toolchain /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local GOMAXPROCS=2
WORKDIR /workspace
ADD --checksum=sha256:54d91cf610deb5e728016a311fa8ca1f7ab9487cfae244bac2c6f5dfd2c9d5db \
    https://codeload.github.com/livekit/egress/tar.gz/171423b0b3e7c6531de270b16f1db4f7a6bd2084 /tmp/egress.tar.gz
RUN tar -xzf /tmp/egress.tar.gz --strip-components=1 && rm /tmp/egress.tar.gz
COPY --from=template /workspace/build/ cmd/server/templates/
# chromedp's 20s process deadline can expire while a cold Chrome image is
# paging in. Bound that phase separately from Egress's page load timeout.
RUN test "$(grep -Fc 'chromedp.NoFirstRun,' pkg/pipeline/source/web.go)" = 1 \
    && sed -i 's/chromedp.NoFirstRun,/chromedp.WSURLReadTimeout(45 * time.Second), chromedp.NoFirstRun,/' pkg/pipeline/source/web.go
# Keep two seconds of PulseAudio history instead of 200 ms. This gives the
# capture thread room to catch up after an encoder stall without changing
# the 10 ms capture interval or inserting silence in the exported file.
RUN test "$(grep -Fc 'pulseSrc.SetProperty("device"' pkg/pipeline/builder/audio.go)" = 1 \
    && sed -i '/pulseSrc.SetProperty("device"/i\    if err = pulseSrc.SetProperty("buffer-time", int64(2000000)); err != nil { return errors.ErrGstPipelineError(err) }' pkg/pipeline/builder/audio.go
RUN --mount=type=cache,target=/root/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    find cmd/server/templates/ -name '*.map' -delete \
    && go get golang.org/x/net@v0.65.0 github.com/pion/dtls/v3@v3.1.16 \
       github.com/go-jose/go-jose/v4@v4.1.9 \
    && go mod verify \
    && mkdir -p /out \
    && CGO_ENABLED=1 GOOS=linux GOARCH=$TARGETARCH GODEBUG=disablethp=1 \
       go build -p 2 -mod=readonly -trimpath -o /out/egress ./cmd/server \
    && go version -m /out/egress > /out/build-info.txt

FROM livekit/egress:v1.15.0@sha256:ac244a40268ce1dd1510fbff6eb529609ec68aceff1602343f79be8ca08c355b
USER root
ARG TARGETARCH
ARG SECURITY_REFRESH=2026-12-11
ARG EGRESS_UID=1000
ARG EGRESS_GID=1000
ENV CHROME_VERSION=159.0.8154.58
# The image pairs a custom GStreamer runtime with distro-provided plugins.
# Excluding the plugins from dpkg would remove them during a security upgrade.
RUN test -n "$SECURITY_REFRESH" \
    && apt-mark hold google-chrome-stable \
    && apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get -y \
       -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold dist-upgrade \
    && apt-mark unhold google-chrome-stable \
    && ldconfig \
    && gst-inspect-1.0 --version | grep -q '^GStreamer 1\.24\.13$' \
    && for plugin in coreelements audioconvert videoconvertscale opus x264 isomp4; do \
         gst-inspect-1.0 "$plugin" >/dev/null || exit 1; \
       done
# Upgrade the installed browser package in place using Google's verified packages.
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) chrome_sha=5ab9d93f3a84a2b1d9b5f40ef0561a5f67a242c073988054654f97ba2fa98e9a ;; \
      arm64) chrome_sha=389039a64fe60c60471237676876d146d13d8ff2dc1045bc3beb598ea2b3626e ;; \
      *) echo "Egress supports amd64 and arm64 only" >&2; exit 1 ;; \
    esac; \
    wget --no-verbose --timeout=60 --tries=2 --retry-on-host-error \
      "https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable/google-chrome-stable_${CHROME_VERSION}-1_${TARGETARCH}.deb" -O /tmp/chrome.deb; \
    echo "$chrome_sha  /tmp/chrome.deb" | sha256sum -c -; \
    test "$(dpkg-deb --field /tmp/chrome.deb Version)" = "${CHROME_VERSION}-1"; \
    test "$(dpkg-deb --field /tmp/chrome.deb Architecture)" = "$TARGETARCH"; \
    DEBIAN_FRONTEND=noninteractive dpkg -i /tmp/chrome.deb; \
    cp /opt/google/chrome/chrome-sandbox /usr/local/sbin/chrome-devel-sandbox; \
    chown root:root /usr/local/sbin/chrome-devel-sandbox; \
    chmod 4755 /usr/local/sbin/chrome-devel-sandbox; \
    test "$(dpkg-query -W -f='${Version}' google-chrome-stable)" = "${CHROME_VERSION}-1"; \
    rm -f /tmp/chrome.deb; \
    apt-get clean; \
    rm -rf /var/lib/apt/lists/*
COPY --from=builder /out/egress /bin/egress
COPY --from=builder /out/build-info.txt /usr/share/livekit-egress/build-info.txt
COPY --from=builder /workspace/LICENSE /usr/share/licenses/livekit-egress/LICENSE
COPY --from=toolchain /usr/local/go/LICENSE /usr/local/go/PATENTS /usr/share/licenses/go/
# Keep the recorder and API on the same numeric owner for the private 0700 spool.
# Remap its home too: overriding only Compose's user leaves Chrome/Pulse unwritable.
RUN test "$EGRESS_UID" -gt 0 && test "$EGRESS_GID" -ge 0 \
    && groupadd --non-unique --gid "$EGRESS_GID" recording \
    && usermod --non-unique --uid "$EGRESS_UID" --gid recording egress \
    && chown -R egress:recording /home/egress
ENV HOME=/home/egress
USER egress
