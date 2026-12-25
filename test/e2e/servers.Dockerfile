# An SMB share and an SSH server to back up to, and the age tool, for the end-to-end tests only.
FROM alpine:3.23
RUN apk add --no-cache acl age attr expect findutils openssh-server rsync samba-server samba-common-tools \
 && adduser -D backup \
 && echo 'backup:ssh pass, "word"' | chpasswd && echo 'root:root-pass' | chpasswd \
 && install -d -o backup -g backup -m 700 /home/backup/.ssh /srv/smb \
 && ssh-keygen -A \
 && printf '%s\n' 'PasswordAuthentication yes' 'PermitRootLogin yes' 'Subsystem sftp internal-sftp' > /etc/ssh/sshd_config \
 && printf '%s\n' '[global]' 'server min protocol = SMB2' 'map to guest = never' 'load printers = no' '[backups]' 'path = /srv/smb' 'read only = no' > /etc/samba/smb.conf \
 && (echo 'smb,pass word'; echo 'smb,pass word') | smbpasswd -s -a backup
CMD ["sh", "-c", "smbd --daemon --no-process-group && exec /usr/sbin/sshd -D -e"]
