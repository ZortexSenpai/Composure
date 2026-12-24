# Composure

Backs up Docker Compose projects: the folder with the Compose file, and the Docker volumes. Backups go to an NFS share, an SMB share, or another computer with rsync over SSH, and everything is managed in a web UI.

It runs as one small container without npm dependencies, and keeps its settings in SQLite.

![Backups](docs/backups.png)

## Features

- **Finds your projects.** Every Compose project on the host is listed with its folder and volumes. Projects without a backup are shown until you set one up.
- **Consistent backups.** The project's containers stop while their data is read, and start again in the order of `depends_on`. Pausing them or leaving them running is possible too.
- **Little downtime.** Containers stop only after the destination has been reached. For archives sent over SSH, they are running again before the upload starts.
- **Two formats.** Compressed archives (`.tar.gz`), or plain files where unchanged files are shared between backups and take no extra space.
- **Restore in the browser**, completely or just single volumes, in place or to another folder.
- **Schedules and retention.** Daily, weekly, monthly or a cron expression, keeping the newest *n* backups.
- **Survives the loss of the host.** Backups describe themselves: point a new installation at the destination, and it finds and restores them.

## Quick start

```sh
git clone https://github.com/ZortexSenpai/Composure.git
cd Composure
docker compose up -d --build
```

Open http://localhost:8080, choose a password, add a destination, and set up a backup for each project.

Composure needs only the Docker socket and a volume for its data. You do not have to mount your project folders or run it privileged: for every backup it starts a short-lived worker container that mounts exactly the folders and volumes it needs, read-only.

> [!IMPORTANT]
> Access to the Docker socket means full control over the host, so whoever can log in to Composure has that too. Set the password right after the first start (or with `ADMIN_PASSWORD`), and do not expose the port to the internet without HTTPS and further protection.

## Destinations

| | Needs | Formats |
|---|---|---|
| **NFS** | An export that the Docker host may mount. For plain files, export it with `no_root_squash` so that file owners can be kept. | Archives, plain files |
| **SMB** | A share and a user who may write to it. | Archives |
| **SSH** | `rsync` and an SSH server on the other computer. Log in with a key that Composure generates, a key of your own, or a password. | Archives, plain files |

NFS and SMB are mounted with the kernel of the Docker host. Any normal Linux host and Unraid can do that; Docker in rootless mode cannot.

Over SSH, the host key is remembered on the first connection. If it changes later, Composure refuses to connect until you tell it to forget the old one.

With plain files over SSH and a user other than root, rsync stores owners and permissions in extended attributes (`--fake-super`), because only root can set them. Composure restores them correctly; when you copy such files by hand, use the same option.

## What is in a backup

```
<destination folder>/
  nextcloud/                        one folder per backup job
    2026-12-24T02-00-00Z/           one per backup, in UTC
      manifest.json                 contents, sizes and checksums
      project.tar.gz                the project folder
      volumes/nextcloud_db.tar.gz   one per volume
      folders/mnt-photos.tar.gz     more folders, if you added any
```

`manifest.json` is written last. A folder without it is an incomplete backup, which Composure ignores and later removes.

Bind mounts inside the project folder are part of it. Bind mounts elsewhere on the host, such as `/mnt/user/appdata`, are not: the form points them out, and you can add them.

Backups contain everything in the project folder, including `.env` files with passwords. Over NFS and SSH they are readable only by the user who wrote them; on SMB, the permissions of the share apply. They are **not encrypted**.

## Restoring

Choose **Restore…** next to a backup. Archives are checked against their checksums first. Then the containers stop, the contents of the selected folders and volumes are replaced, and the containers start again. Files that the backup excludes stay untouched.

![Restore](docs/restore.png)

**On a new host**, install Composure, add the same destination, and choose **Look for backups** on its page. After restoring a project, start it with `docker compose up -d` in its folder.

**Without Composure**, archives are ordinary tar files. In the folder of the backup, run as root:

```sh
tar -xzpf project.tar.gz -C /opt/stacks/nextcloud --numeric-owner

docker run --rm -v nextcloud_db:/volume -v "$PWD/volumes:/backup:ro" debian \
  tar -xzpf /backup/nextcloud_db.tar.gz -C /volume --numeric-owner --acls --xattrs --xattrs-include='*'
```

Use GNU tar, as here. The one in Alpine (BusyBox) does not understand sparse files.

## Configuration

Everything else is set in the web UI. Each variable can also be read from a file by appending `_FILE` to its name, for Docker secrets.

| Variable | Default | Description |
|---|---|---|
| `TZ` | `UTC` | Time zone for schedules. |
| `ADMIN_PASSWORD` | – | Password for the web UI. Without it, you choose one on first use. Also the way back in if you forget the password. |
| `SECRET_KEY` | – | Encrypts the saved credentials. Without it, a key is generated in `/data/secret.key`. |
| `PORT`, `HOST` | `8080`, `0.0.0.0` | Listening port and address. |
| `DOCKER_HOST` | `unix:///var/run/docker.sock` | Another socket, or `tcp://host:port` for a socket proxy. |
| `DATA_DIR` | `/data` | Where the database is. |
| `WORKER_IMAGE` | Composure's own image | Image for the workers; only needed when running outside a container. |

Credentials are encrypted in the database (AES-256-GCM) and never sent back to the browser. The generated key is in the same volume as the database, so protect that volume; with `SECRET_KEY`, a copy of the volume alone is useless.

Good to know:

- Backups run one after another, never at the same time.
- Backups that were due while Composure was not running are skipped, so that starting it never stops containers unexpectedly.
- If Composure is stopped or killed during a backup, it starts the stopped containers again, at the latest when it is back.
- Archives for SSH destinations are first written to Docker's storage on the host, so there must be enough free space for one compressed backup.

## Development

Node.js 24 or newer; there is nothing to install.

```sh
npm test                # unit tests, without Docker
npm run test:e2e        # real containers and NFS, SMB and SSH servers; Linux with nfs-kernel-server
npm run dev             # http://localhost:8080, restarts on changes
```

`npm run dev` needs Docker, and the image for the workers: `docker build -t composure .`

| Folder | |
|---|---|
| `server/` | Web server, scheduler, and `runner.js`, which carries out backups and restores |
| `worker/` | Runs in the worker containers: mounts, packs, copies |
| `public/` | Web UI, plain JavaScript without a build step |
