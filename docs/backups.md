# Backup and restore

Run these commands from the repository root. The utility uses `.env` and `infra/compose.production.yaml`; `--project` selects the same Compose project used by the deployment, including deployments with the optional edge overlay. It requires the prebuilt app image and a running PostgreSQL service. It does not start dependent services or publish container ports.

Keep app and egress stopped throughout backup or restore. Prevent other operators or service managers from starting them until the operation finishes. A cold backup keeps the database snapshot and ciphertext files consistent.

```sh
docker compose --env-file .env -f infra/compose.production.yaml --profile egress stop app egress
node scripts/backup.mjs backup /absolute/offline/covemeet-backup --project meeting-platform
```

The destination must be a new directory outside the repository. It is created with mode `0700`; files use mode `0600`. `database.dump` is a PostgreSQL custom-format snapshot without owner or ACL assignments. `recordings.tar` contains only regular files from the encrypted-recordings volume. `SHA256SUMS` is written only after both exports and archive validation succeed. A failed backup directory is incomplete and cannot be reused as a new destination.

The archive uses ustar and supports individual ciphertext files up to 8 GiB minus 1 byte. Backup explicitly rejects larger files. This is below the application's general 64 GiB recording limit; deployments with larger encrypted files need a backup method that supports those sizes. The production Compose raw spool is limited to 4 GiB, but encrypted-volume contents are checked independently.

The database contains private meeting data. The backup utility does not encrypt the backup directory. Store it on a trusted, encrypted offline medium. Keep `.env`, recording keyring or KMS recovery/access materials, PostgreSQL certificates/keys, and deployment configuration separately. They are not exported by this utility. Raw recordings are not backed up. S3/object-storage contents require a separate provider backup and are not included in the local ciphertext volume archive.

To restore, create a separate Compose project with new volumes, the matching prebuilt image, and the required configuration/key materials. Start only its PostgreSQL service. Do not start app first: startup creates database tables, and restore requires an empty database and an empty ciphertext volume.

```sh
docker compose --env-file .env -f infra/compose.production.yaml -p recovery build app
docker compose --env-file .env -f infra/compose.production.yaml -p recovery up -d --no-deps postgres
node scripts/backup.mjs restore /absolute/offline/covemeet-backup --project recovery
```

The build creates the project-specific `recovery-app` image without starting the application.

Restore verifies both checksums and accepts only flat regular-file archive entries. It rejects links, traversal, duplicate names, and unexpected tar metadata. It checks the dump with `pg_restore --list` before creating or writing the ciphertext volume, then checks both target stores before writing. It restores ciphertext and runs `pg_restore --single-transaction --exit-on-error --no-owner --no-acl` as the `meeting` role. This role must own the fresh database; it does not need superuser privileges. The dump preflight checks the archive structure; database compatibility and SQL errors can still fail during the transactional restore.

## Resume an interrupted restore

Leave the application and recorder stopped. If a disk filled up or the database transaction failed, fix the cause and retry with the same backup and recovery project.

```sh
node scripts/backup.mjs restore /absolute/offline/covemeet-backup --project recovery --resume
```

The database must still be empty. Covemeet first mounts the ciphertext volume read-only and compares every existing file with the archive. It accepts complete files and exact prefixes left by an interrupted write. It refuses unrelated files, links, different contents or unsafe permissions. If the check passes, it appends missing bytes, creates missing files and retries the database transaction. Use a new recovery project if the files differ.

If the database transaction already committed, check the recovered data before retrying. Start the deployment and verify readiness, meeting state and access to a known encrypted recording with the restored keys before directing traffic to it. Keep the original backup until that verification is complete.
