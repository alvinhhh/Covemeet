FROM postgres:17.12-alpine3.24@sha256:df4939fd88f9ee26401fafed5288c170bd5898da6bf640aa904192aed8f18c1c
# Preserve the inherited entrypoint, TLS startup utilities and license files.
RUN apk add --no-cache --upgrade 'busybox>=1.37.0-r32' 'krb5-libs>=1.22.4-r0'
