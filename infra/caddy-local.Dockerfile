FROM --platform=$BUILDPLATFORM golang:1.26.12-trixie@sha256:d4ca7b1da911392371dfaa6475e733b7a6426da36ab8d28ccc7b0899c8191cf9 AS builder
ARG TARGETARCH
ENV GOTOOLCHAIN=local GOMAXPROCS=2 CGO_ENABLED=0 GOOS=linux
WORKDIR /upstream
ADD --checksum=sha256:7b8de20699ec38a43c97d70dd5347ed8e19d3db96d0c9d76ded020f018cb6e5e \
    https://codeload.github.com/caddyserver/caddy/tar.gz/0d98caea58f794f88e709b1bef2880996a471bca /tmp/caddy.tar.gz
RUN tar -xzf /tmp/caddy.tar.gz --strip-components=1 \
    && rm /tmp/caddy.tar.gz \
    && mkdir -p /build /out /licenses/go \
    && cp cmd/caddy/main.go /build/main.go \
    && cp LICENSE AUTHORS /licenses/ \
    && cp /usr/local/go/LICENSE /usr/local/go/PATENTS /licenses/go/

# Build Caddy as a dependency so its release version is retained in build information.
WORKDIR /build
RUN go mod init covemeet-caddy \
    && go get github.com/caddyserver/caddy/v2@v2.11.9 \
       github.com/smallstep/certificates@v0.30.3-0.20261105213751-6d5a251fbe01 \
       go.step.sm/crypto@v0.94.0 \
       github.com/go-jose/go-jose/v4@v4.1.9 \
       github.com/klauspost/compress@v1.20.2 \
       golang.org/x/net@v0.65.0 \
    && go mod tidy \
    && go mod verify \
    && go list -m -f '{{.Path}} {{.Version}}' all > /tmp/modules.txt \
    && grep -Fx 'github.com/caddyserver/caddy/v2 v2.11.9' /tmp/modules.txt \
    && grep -Fx 'github.com/smallstep/certificates v0.30.3-0.20261105213751-6d5a251fbe01' /tmp/modules.txt \
    && grep -Fx 'go.step.sm/crypto v0.94.0' /tmp/modules.txt \
    && grep -Fx 'github.com/go-jose/go-jose/v4 v4.1.9' /tmp/modules.txt \
    && grep -Fx 'golang.org/x/net v0.65.0' /tmp/modules.txt \
    && GOARCH=$TARGETARCH go build -p 2 -mod=readonly -trimpath \
       -tags nobadger,nomysql,nopgx -ldflags='-s -w' -o /out/caddy . \
    && go version -m /out/caddy > /out/build-info.txt \
    && ! grep -F 'github.com/go-jose/go-jose/v3' /out/build-info.txt

# Retain license and notice files for the modules linked into this binary.
RUN set -eu; \
    GOARCH=$TARGETARCH go list -mod=readonly -tags nobadger,nomysql,nopgx \
       -deps -f '{{with .Module}}{{.Dir}}{{end}}' . > /tmp/module-dirs.txt \
    && sort -u /tmp/module-dirs.txt > /tmp/module-dirs.sorted \
    && while IFS= read -r module_dir; do \
         test -n "$module_dir" || continue; \
         find "$module_dir" -maxdepth 1 -type f \
           \( -iname '*license*' -o -iname '*notice*' -o -iname 'copying*' \) \
           -exec cp --parents -t /licenses {} +; \
       done < /tmp/module-dirs.sorted

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf
RUN apk upgrade --no-cache \
    && apk add --no-cache 'busybox>=1.37.0-r32' ca-certificates tzdata \
    && for utility in sh wget seq test cat sleep; do \
         command -v "$utility" >/dev/null || exit 1; \
       done \
    && mkdir -p /config/caddy /data/caddy /etc/caddy /usr/share/caddy /srv \
    && chmod 0700 /config/caddy /data/caddy
ENV CADDY_VERSION=v2.11.9 XDG_CONFIG_HOME=/config XDG_DATA_HOME=/data
COPY --from=builder /out/caddy /usr/bin/caddy
COPY --from=builder /out/build-info.txt /usr/share/caddy/build-info.txt
COPY --from=builder /licenses/ /usr/share/licenses/caddy/
# Existing certificate volumes may contain private keys owned by UID 0.
USER 0:0
EXPOSE 80 443 443/udp 2019
WORKDIR /srv
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
