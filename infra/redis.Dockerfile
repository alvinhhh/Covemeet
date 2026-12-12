FROM redis:8.2.13-alpine3.22@sha256:c2f846a0f0768d6b8049518442de3de14b71e07e12a1450fcb2573602ac0dcf3
# Preserve the inherited entrypoint, health-check utilities and license files.
RUN apk add --no-cache --upgrade 'busybox>=1.37.0-r21'
