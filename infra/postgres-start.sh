#!/bin/sh
set -eu

# The bind mount can have a different owner on each host. PostgreSQL needs
# its own private key with mode 0600, including on Docker Desktop.
chown postgres:postgres /run/postgres-tls
install -o postgres -g postgres -m 0600 /etc/postgresql/server.key /run/postgres-tls/server.key

# Only the initial bootstrap uses this password. Administration stays on the
# local socket and the application has a separate, non-superuser role.
POSTGRES_PASSWORD="$(head -c 32 /dev/urandom | base64)"
export POSTGRES_PASSWORD
exec docker-entrypoint.sh "$@"
