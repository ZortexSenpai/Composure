# Stands in for a VPS: a computer with a Docker of its own, reached over SSH. For the end-to-end tests only.
FROM docker:29-dind
RUN apk add --no-cache acl attr openssh-server rsync sudo \
 && adduser -D admin && echo 'admin:admin-pass' | chpasswd && echo 'root:root-pass' | chpasswd \
 && echo 'admin ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/admin \
 && install -d -o admin -g admin -m 700 /home/admin/.ssh \
 && ssh-keygen -A \
 && printf '%s\n' 'PasswordAuthentication yes' 'PermitRootLogin yes' > /etc/ssh/sshd_config
ENV DOCKER_TLS_CERTDIR=""
ENTRYPOINT []
CMD ["sh", "-c", "/usr/sbin/sshd && exec dockerd-entrypoint.sh dockerd --host=unix:///var/run/docker.sock"]
