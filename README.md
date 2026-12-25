# Composure

Backs up Docker Compose projects: the folder with the Compose file, and the Docker volumes. The projects can be on the same host, on another computer such as a VPS, or on a share. Backups go to an NFS or SMB share, to another computer with rsync over SSH, to an S3 bucket, or to a local folder, and everything is managed in a web UI.

It runs as one small container without npm dependencies, and keeps its settings in SQLite.

![Backups](docs/backups.png)

![Calendar](docs/calendar.png)

## Features

- **Finds your projects.** Every Compose project on the host is listed with its folder and volumes. Projects without a backup are shown until you set one up.
- **Backs up other computers too.** A VPS needs only SSH, rsync and its own Docker; nothing has to be installed or opened there. Its volumes are included, and its containers stopped, just like on the host.
- **Consistent backups.** The project's containers stop while their data is read, and start again in the order of `depends_on`. Pausing them or leaving them running is possible too.
- **Little downtime.** Containers stop only after the destination has been reached. For archives sent over SSH, they are running again before the upload starts. From another computer, everything is copied first while they run, and after stopping them only what has changed.
- **Two formats.** Compressed archives (`.tar.gz`), or plain files where unchanged files are shared between backups and take no extra space.
- **Restore in the browser**, completely or just single volumes, in place or to another folder.
- **Download a backup** as one file. Encrypted ones are decrypted on the way.
- **One destination, many folders.** Set up a share or computer once, and browse its folders to choose where each project goes.
- **Schedules and retention.** Daily, weekly, monthly or a cron expression, keeping the newest *n* backups.
- **Encryption**, if you want it: with a password per destination or per backup, in the open format of [age](https://age-encryption.org).
- **Notifications** when a backup fails, through ntfy, Discord, Telegram, email or a webhook.
- **Calendar.** See at a glance what is scheduled when, and how past backups went.
- **Survives the loss of the host.** Backups describe themselves: point a new installation at the destination, and it finds and restores them.

## Quick start

Save [`docker-compose.yml`](docker-compose.yml) in a folder on your Docker host, and run this in it:

```sh
docker compose up -d
```

Or without Compose:

```sh
docker run -d --name composure --restart unless-stopped --stop-timeout 120 \
  -p 8080:8080 -e TZ=Europe/Berlin \
  -v /var/run/docker.sock:/var/run/docker.sock -v composure-data:/data \
  ghcr.io/zortexsenpai/composure:latest
```

Open http://localhost:8080, choose a password, add a destination, and set up a backup for each project.

Composure needs only the Docker socket and a volume for its data. You do not have to mount your project folders or run it privileged: for every backup it starts a short-lived worker container that mounts exactly the folders and volumes it needs, read-only. (**Browse…** mounts all folders of the host, read-only, to list their names.)

> [!IMPORTANT]
> Access to the Docker socket means full control over the host, so whoever can log in to Composure has that too. Set the password right after the first start (or with `ADMIN_PASSWORD`), and do not expose the port to the internet without HTTPS and further protection.

### Behind a reverse proxy

[`docker-compose.yml`](docker-compose.yml) contains labels for Traefik, commented out. Remove the `#` in front of the labels and both `networks`, set your domain and the names your Traefik uses, and remove `ports`, so that nobody can get around the proxy.

If the proxy already has a login, such as Authelia, Authentik or basic auth, you can turn off the one of Composure with `DISABLE_AUTH: "true"`.

> [!CAUTION]
> With `DISABLE_AUTH`, whoever can reach Composure controls the Docker host, without any password. Use it only if the proxy asks for a login on this domain, and do not publish the port: otherwise every device in your network has access, and so may websites that someone opens there (DNS rebinding). Containers in the same Docker network always get around the proxy.

### Versions and updates

Images are published for `linux/amd64` and `linux/arm64` with every [release](https://github.com/ZortexSenpai/Composure/releases). Use `latest`, a major version (`1`), a minor version (`1.4`) or an exact version (`1.4.2`). To update:

```sh
docker compose pull && docker compose up -d
```

Settings and existing backups are kept. A backup that is running is cancelled, and its containers start again. Let a running restore finish first.

To build the image yourself instead, run `docker build -t composure .` in a clone of this repository, and use `composure` as the image.

## Sources

Projects on the Docker host that Composure runs on need no source. For others, add one under **Sources**, and choose it when you set up the backup.

| | Needs | Can back up |
|---|---|---|
| **Another computer (SSH)** | An SSH server and `rsync` 3.1.3 or newer, and a login as root or as a user with `sudo`. | Folders and volumes. Containers are stopped, paused or left running. |
| **NFS, SMB** | A share that the Docker host may read; to restore, also write. For NFS, export it with `no_root_squash`, or files that only root may read cannot be backed up. | Folders. A share has no Docker, so stop the containers yourself if they write to the data. |

**Example: from a VPS to a local folder.** Add the VPS as a source. Composure shows a command that allows its SSH key there. After **Test**, the page lists the Compose projects of the VPS. Then add a destination of the type *Folder on this host*, and set up a backup for each project.

A user other than root needs **Use sudo** to read all files and volumes. sudo must work without a password for `rsync` and `docker`, for example with this line in `/etc/sudoers.d/composure` on the VPS:

```
admin ALL=(root) NOPASSWD: /usr/bin/rsync, /usr/bin/docker
```

This makes the user as powerful as root there, and so does access to Composure. Docker is used through the SSH connection; do not open its port.

If the connection breaks while containers on the other computer are stopped, Composure keeps trying until it has started them again, also after a restart. The run stays active until then.

Volumes that Docker itself mounts from elsewhere, such as NFS volumes, cannot be read on another computer. They are left out with a warning.

## Destinations

| | Needs | Formats |
|---|---|---|
| **NFS** | An export that the Docker host may mount. For plain files, export it with `no_root_squash` so that file owners can be kept. | Archives, plain files |
| **SMB** | A share and a user who may write to it. | Archives |
| **SSH** | `rsync` and an SSH server on the other computer. Log in with a key that Composure generates, a key of your own, or a password. | Archives, plain files |
| **S3** | A bucket at Amazon S3, or at any provider or server with the same API, such as Backblaze B2, Cloudflare R2, Wasabi, Hetzner, MinIO or Garage; and an access key for it. | Archives |
| **Folder on this host** | An existing folder. It is not created automatically: if its disk is not mounted, the backup fails instead of filling the system disk. A copy on the same disk as the original does not survive that disk. | Archives, plain files |

NFS and SMB are mounted with the kernel of the Docker host. Any normal Linux host and Unraid can do that; Docker in rootless mode cannot.

One destination serves any number of backups. Each one gets a folder of its own there: named after the backup, unless you choose another with **Browse…** or type a path like `docker/nextcloud`. New folders are created by the first backup. To be able to choose from a whole share, leave the folder of the destination itself empty.

Over SSH, the host key is remembered on the first connection. If it changes later, Composure refuses to connect until you tell it to forget the old one.

If the connection to another computer breaks during a backup or restore, Composure connects again and continues where it stopped. It gives up only after several attempts in a row that got no further.

For large folders such as photo libraries, use **plain files**: each backup then transfers only what is new. An archive is packed and sent as a whole every time. The first backup as plain files takes as long as copying everything, and the containers are stopped during that time unless you let them keep running for this one.

With plain files over SSH and a user other than root, rsync stores owners and permissions in extended attributes (`--fake-super`), because only root can set them. Composure restores them correctly; when you copy such files by hand, use the same option.

### S3

Enter the endpoint as your provider shows it, for example `https://s3.us-west-004.backblazeb2.com`, or nothing for Amazon S3. For a server in your own network without a certificate, start it with `http://`; one with a self-signed certificate is refused. The region is found out automatically in most cases.

The bucket must exist already. The access key has to list the bucket, and to read, write and delete objects. At Amazon, this policy is enough:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": ["s3:ListBucket", "s3:ListBucketMultipartUploads"], "Resource": "arn:aws:s3:::my-backups" },
    { "Effect": "Allow", "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"], "Resource": "arn:aws:s3:::my-backups/*" }
  ]
}
```

- **Turn on [encryption](#encryption).** Otherwise your provider can read the backups, including passwords in `.env` files.
- Each backup is uploaded as a whole and takes its full size in the bucket, so the space and the costs grow with the number of backups you keep. For large folders such as photo libraries, plain files on another kind of destination are usually the better choice.
- If the connection breaks, only the parts of 8 MB that were on their way are sent again.
- If the bucket keeps old versions of objects, deleted backups go on taking up space there. Add a lifecycle rule that removes old versions, and also one for incomplete multipart uploads: Composure deletes those itself, but cannot if it never gets to run again.

### Encryption

Each destination has an option to encrypt its new backups with a password. A single backup can also have its own password, for example if other people may open the rest: choose **Own password** in its form. This works with destinations that do not encrypt, too.

Composure encrypts the archives before they leave the Docker host, in the format of [age](https://age-encryption.org) (scrypt and ChaCha20-Poly1305).

> [!WARNING]
> Keep the password outside of this host too, for example in a password manager. Without it, nobody can restore the backups, and Composure cannot show it to you.

- Encryption works only with archives, not with plain files.
- The project folder, volumes and more folders are encrypted. `manifest.json` is not, so that Composure can find the backups again: names, paths, sizes and dates stay readable.
- Backups that exist already stay as they are when you turn encryption on or off, or change the password. Composure remembers earlier passwords to restore them, also after you delete a backup job that had its own.
- If Composure does not know the password of a backup, for example on a new host, it asks for it when you restore, and remembers it.

## Notifications

Add them under **Settings**. Each one can report failures only, failures and warnings, or every backup and restore.

| | You need |
|---|---|
| **ntfy** | The address of a topic, at ntfy.sh or on your own server, and an access token if the topic is protected. |
| **Discord** | The URL of a webhook for the channel. |
| **Telegram** | The token of a bot, and the ID of the chat. |
| **Email** | An SMTP server, with STARTTLS, TLS or, inside your own network, without encryption. |
| **Webhook** | An address that takes a POST request with JSON: `title`, `message`, `priority` (0 to 10), `status`, `kind`, `name` and `at`. Works with Gotify as it is: `https://gotify.example.com/message?token=…` |
| **Sign of life** | A ping or push URL of a service such as Healthchecks.io or Uptime Kuma. Composure calls it every minute, and the service alerts you when the calls stop. This is the only way to learn that Composure itself, or the whole host, is down. |

If a message cannot be sent, for example because the network is down, Composure tries again for a day, also after a restart. The start page says so in the meantime. A scheduled backup that fails again for the same reason is reported at most every 12 hours. Backups that you cancel are not reported.

Messages contain the names of backups and error messages, which may include paths and host names.

## What is in a backup

```
<destination folder>/
  nextcloud/                        the folder you chose for this backup job
    2026-12-24T02-00-00Z-1b9d6bcd/  one per backup: the time in UTC, and a code for the job
      manifest.json                 contents, sizes and checksums
      project.tar.gz                the project folder
      volumes/nextcloud_db.tar.gz   one per volume
      folders/mnt-photos.tar.gz     more folders, if you added any
```

Encrypted archives end in `.tar.gz.age`.

`manifest.json` is written last. A folder without it is an incomplete backup, which Composure ignores and later removes.

Bind mounts inside the project folder are part of it. Bind mounts elsewhere on the host, such as `/mnt/user/appdata`, are not: the form points them out, and you can add them.

Backups contain everything in the project folder, including `.env` files with passwords. Over NFS and SSH they are readable only by the user who wrote them; on SMB and S3, the permissions of the share or bucket apply. They are only encrypted if you [turn that on](#encryption).

If a volume of the project was in earlier backups but is missing now, the backup is made without it and ends with a warning. This happens after `docker compose down -v`, or after `docker compose down` with external volumes, which Composure can only find through the containers. The newest backup with the volume is kept for a week and at least three more backups, even if it is older than the ones to keep.

## Restoring

Choose **Restore…** next to a backup. Archives are checked against their checksums first. Then the containers stop, the contents of the selected folders and volumes are replaced, and the containers start again. Files that the backup excludes stay untouched.

A backup goes back to where it was made. With **Restore to**, it can also go to this Docker host or another source, for example to move a project from a VPS to your home server.

![Restore](docs/restore.png)

**On a new host**, install Composure, add the same destination, and choose **Look for backups** on its page. It searches up to six folders deep, and skips system folders such as `#recycle` and `.snapshots`. For encrypted backups, it asks for the password when you restore. After restoring a project, start it with `docker compose up -d` in its folder.

**Without Composure**, archives are ordinary tar files. In the folder of the backup, run as root:

```sh
tar -xzpf project.tar.gz -C /opt/stacks/nextcloud --numeric-owner

docker run --rm -v nextcloud_db:/volume -v "$PWD/volumes:/backup:ro" debian \
  tar -xzpf /backup/nextcloud_db.tar.gz -C /volume --numeric-owner --acls --xattrs --xattrs-include='*'
```

Use GNU tar, as here. The one in Alpine (BusyBox) does not understand sparse files.

Encrypted archives need [age](https://github.com/FiloSottile/age#installation) first, which asks for the password. For example:

```sh
age -d project.tar.gz.age | tar -xzpf - -C /opt/stacks/nextcloud --numeric-owner
```

## Downloading

Choose **Download…** next to a backup to get it as one `.tar` file. It holds the folder of the backup as [described above](#what-is-in-a-backup): an archive for each folder and volume or, for plain files, the files themselves.

- **Encrypted backups are decrypted** for the download, so keep the file safe. If Composure does not know the password, it asks for it.
- **From SSH and S3**, the backup is first copied to Docker's storage on the host, so there must be enough free space for it. From NFS, SMB and local folders, it is sent directly.
- **If something goes wrong** on the way, for example because an archive is damaged, the browser shows the download as failed, and Composure says why.

How to unpack the archives is described [above](#restoring), under "Without Composure". Or unpack the `.tar` file as root in the folder of a destination, and choose **Look for backups** on its page: Composure can then restore it like any other backup.

## Configuration

Everything else is set in the web UI. Each variable can also be read from a file by appending `_FILE` to its name, for Docker secrets.

| Variable | Default | Description |
|---|---|---|
| `TZ` | `UTC` | Time zone for schedules. |
| `ADMIN_PASSWORD` | – | Password for the web UI. Without it, you choose one on first use. Also the way back in if you forget the password. |
| `DISABLE_AUTH` | `false` | `true` turns the login off. Only [behind a reverse proxy](#behind-a-reverse-proxy) with a login of its own. A password that was set before counts again when you remove it. |
| `SECRET_KEY` | – | Encrypts the saved credentials. Without it, a key is generated in `/data/secret.key`. |
| `PORT`, `HOST` | `8080`, `0.0.0.0` | Listening port and address. |
| `DOCKER_HOST` | `unix:///var/run/docker.sock` | Another socket, or `tcp://host:port` for a socket proxy. |
| `DATA_DIR` | `/data` | Where the database is. |
| `WORKER_IMAGE` | Composure's own image | Image for the workers; only needed when running outside a container. |

Credentials and the passwords of encrypted backups are encrypted in the database (AES-256-GCM) and never sent back to the browser. The generated key is in the same volume as the database, so protect that volume; with `SECRET_KEY`, a copy of the volume alone is useless.

Good to know:

- Backups run one after another, never at the same time.
- Backups that were due while Composure was not running are skipped, so that starting it never stops containers unexpectedly.
- If Composure is stopped or killed during a backup, it starts the stopped containers again, at the latest when it is back.
- Archives for SSH and S3 destinations are first written to Docker's storage on the host, so there must be enough free space for one compressed backup.
- Archives of data from another computer need space there for an uncompressed copy too, and all data is transferred every time. Plain files on NFS or in a local folder need neither: only what has changed since the last backup is transferred.

## Development

Node.js 24 or newer; there is nothing to install.

```sh
npm test                # unit tests, without Docker
npm run test:e2e        # real containers and NFS, SMB, SSH and S3 servers; Linux with nfs-kernel-server
npm run dev             # http://localhost:8080, restarts on changes
```

`npm run dev` needs Docker, and the image for the workers: `docker build -t composure .`

| Folder | |
|---|---|
| `server/` | Web server, scheduler, and `runner.js`, which carries out backups and restores |
| `worker/` | Runs in the worker containers: mounts, packs, copies |
| `public/` | Web UI, plain JavaScript without a build step |

### Releases

Releases are automatic. Every push to `main` runs [`release.yml`](.github/workflows/release.yml), which runs all tests and then [semantic-release](https://semantic-release.gitbook.io). semantic-release reads the [Conventional Commits](https://www.conventionalcommits.org) since the last release and picks the next version:

| Commit | Release | Example |
|---|---|---|
| `fix: …`, `perf: …` | patch | 1.4.2 → 1.4.3 |
| `feat: …` | minor | 1.4.2 → 1.5.0 |
| `feat!: …`, or a `BREAKING CHANGE:` footer on any type | major | 1.4.2 → 2.0.0 |
| `docs:`, `chore:`, `ci:`, `refactor:`, `test:`, `build:`, `style:` | none | |

If there is something to release, the workflow:

1. updates the version in `package.json`, and adds the notes to `CHANGELOG.md`;
2. commits this as `chore(release): x.y.z [skip ci]` and tags it `vx.y.z`;
3. creates a GitHub release with the generated notes;
4. builds and pushes the Docker image to `ghcr.io` (tags `x.y.z`, `x.y`, `x` and `latest`).

With merge commits or rebasing, the messages of the individual commits count. With squash merging, the title of the pull request does, which [`pr-title.yml`](.github/workflows/pr-title.yml) checks.
