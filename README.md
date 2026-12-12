# Covemeet

Covemeet is self-hosted video meeting software. Guests join in their browser with a link or a meeting code and password. No app to install, no guest account to create.

Built with React, TypeScript, LiveKit, Fastify, PostgreSQL and Redis.

## Features

- **Meetings and webinars** with screen sharing, chat, and presenter/viewer roles.
- **Viewing controls** for gallery or speaker layout, pinning, hiding self-view and zooming shared screens. Choose microphone, camera and supported speaker outputs in the call.
- **Host controls** for admitting guests, locking meetings, muting microphones, disabling cameras, kicking participants and banning them from a meeting.
- **Reactions** let participants send likes, applause and other responses during a meeting.
- **Room spotlight** lets hosts and co-hosts feature a participant. Personal pins override the shared spotlight; screen shares keep priority.
- **Breakout rooms** with separate chat, host announcements and return-to-main controls.
- **Shared whiteboard** with drawing, text, pan and zoom, and host editing controls.
- **Custom branding** with your own name, logo, background and landing page.
- **Optional encrypted recordings** with password-protected, revocable 24-hour download links. Self-hosted installations can use their own recording keys.
- **Flexible setup** with custom meeting codes and separate domains for the control panel and meetings.

## Run on your own server

Use the [single-server setup](docs/deployment.md#single-server-installation) for meetings over the internet. It includes HTTPS, a private database, a media server and optional TURN for restricted networks. You'll need a Linux host with Docker, a domain and a reachable IPv4 address.

Keep a copy of the [backup and restore instructions](docs/backups.md) with your deployment. A host restart interrupts active calls.

## Try it locally

You'll need Node.js 22.12+, npm and Docker Compose.

For an additional checkout, set the project name and image tag described below after setup and before running Docker commands.

```sh
npm ci
npm run setup
docker compose --profile mail pull postgres redis mailpit
docker compose build livekit
docker compose --profile mail up -d --no-build --pull never --wait
npm run dev
```

Open [localhost:5173](http://localhost:5173), create a meeting and share the guest link and password. Join from another browser profile to try the lobby and host controls.

The setup script generates `.env` and the local service configuration. Use `CREATION_KEY` from `.env` when creating meetings or editing branding. Test emails appear in [Mailpit](http://localhost:8025).

The default development project is `meeting-platform-dev`. Before starting a second checkout, add a unique project name and LiveKit image tag to its generated `.env`:

```dotenv
COMPOSE_PROJECT_NAME=covemeet-dev-two
COVEMEET_LIVEKIT_IMAGE=covemeet-livekit:dev-two
```

Keep each project's `.env` with its database volume. PostgreSQL sets its password only when the volume is first initialized; a new `.env` cannot reset an existing volume's password. A unique image tag also prevents development builds from replacing another installation's local LiveKit image.

Project names do not change host ports. The quickstart uses 4100, 5173, 55432, 7880–7882, 1025 and 8025. Before switching, run `docker compose --profile mail stop` from the other development checkout and stop its dev process. Use a separate host or VM when these ports belong to another installation. Vite exits if 5173 is occupied, keeping the configured browser origin consistent.

For a Docker setup with HTTPS and separate portal and meeting domains, follow the [local HTTPS guide](docs/local-https.md).

## Scheduled meetings

In the Control Panel, choose **Schedule meeting** to create a one-off meeting. Enter its details, password, time zone, start time and end time. If a local time occurs twice when clocks change, select the intended time offset.

- Keep the **Organizer link** private. Anyone with it can manage and host that meeting.
- Share the **Guest link** and meeting password. Use **Download calendar** to save a calendar invitation.
- Use **Edit schedule** or **Cancel meeting** before starting the meeting.
- Use **Start meeting** when the scheduled start window opens. Guests can then join through the same guest link, and the usual lobby and live controls apply. Later, **Open as host** replaces the previous host access.

The scheduled end time closes the start window. An active call continues until you choose **End for everyone** or reach the server's session limit. If the organizer loses the link, an operator with the `CREATION_KEY` can choose **Recover organizer access** to replace it.

## Development

```sh
npm run check
npm test
npm run build
```

| Directory | Contents |
| --- | --- |
| `apps/web` | Meeting UI and self-hosted control panel |
| `apps/api` | Meetings, permissions, recordings and signaling |
| `apps/phone` | Experimental SIP gateway and audio relay |
| `packages/recording` | Recording encryption and storage |
| `infra` | Docker, proxy and media-server configuration |
| `scripts/validation` | Media and integration tests |

## Documentation

- [Self-hosting and configuration](docs/deployment.md)
- [Backup and restore](docs/backups.md)
- [Release checks](docs/verification.md)
- [Browser and media tests](scripts/validation/README.md)
- [Meeting capacity](docs/capacity.md)
- [Recording tests](docs/recording-test.md)
- [Local HTTPS setup](docs/local-https.md)
- [Recording storage and encryption keys](docs/recording-storage.md)
- [Phone and SIP development](docs/phone-sip-design.md)
- [Security](docs/security-controls.md)
- [Roadmap and project status](docs/requirements-ledger.md)

## Contributing

Bug reports and pull requests are welcome. Include steps to reproduce bugs, and run the checks above before submitting code changes.

## License

[Apache 2.0](LICENSE).
