FROM golang:1.26.12-trixie@sha256:d4ca7b1da911392371dfaa6475e733b7a6426da36ab8d28ccc7b0899c8191cf9 AS builder
WORKDIR /workspace
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libopus-dev libopusfile-dev libsoxr-dev \
    && rm -rf /var/lib/apt/lists/*
ADD --checksum=sha256:e361d23a4889e4a2be0394f98705c4b2828ea759517706e0186abeb4bb8ff7ad \
    https://codeload.github.com/livekit/sip/tar.gz/357f3a9597b182be3e7610b5a86e3fe9f542787b /tmp/sip.tar.gz
RUN tar -xzf /tmp/sip.tar.gz --strip-components=1 && rm /tmp/sip.tar.gz
# Rebuild the same release to fix Go and HTTP/2 vulnerabilities in its upstream image.
ENV GOTOOLCHAIN=local GOMAXPROCS=2
RUN go get golang.org/x/net@v0.65.0 github.com/pion/dtls/v3@v3.1.16 \
    && CGO_ENABLED=1 go build -p 2 -trimpath \
       -ldflags "-X github.com/livekit/sip/version.Version=v1.17.0" \
       -o /livekit-sip ./cmd/livekit-sip

# Upstream starts TCP/UDP5060 even when TLS is configured. A container-only
# firewall prevents any plaintext SIP listener from becoming a usable ingress.
FROM livekit/sip:v1.17.0@sha256:d3c6441eb0918a81ab9e48ba7df6f02c1eebbeace42c963b2c6a6e5418675671
COPY --from=builder /livekit-sip /usr/bin/livekit-sip
COPY --from=builder /workspace/LICENSE.txt /workspace/NOTICE /usr/share/licenses/livekit-sip/
RUN apt-get update && apt-get install -y --no-install-recommends iptables \
    libssl3t64 openssl openssl-provider-legacy libpcre2-8-0 \
    apt libapt-pkg7.0 libc6 libc-bin zlib1g login.defs passwd \
    && for package in login.defs passwd; do \
         dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge '1:4.17.5-0+deb13u1' || exit 1; \
       done \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' zlib1g)" ge '1:1.3.dfsg+really1.3.1-1+deb13u1' \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' apt)" ge '3.0.4' \
    && for package in libc6 libc-bin; do \
         dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge '2.41-12+deb13u6' || exit 1; \
       done \
    && for package in libssl3t64 openssl openssl-provider-legacy; do \
         dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge '3.5.10-1~deb13u1' || exit 1; \
       done \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libpcre2-8-0)" ge '10.46-1~deb13u3' \
    && rm -rf /var/lib/apt/lists/*
COPY infra/sip/entrypoint.sh /usr/local/bin/covemeet-sip-entrypoint
ENTRYPOINT ["/bin/sh", "/usr/local/bin/covemeet-sip-entrypoint"]
