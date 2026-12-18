# SFTP server for the tests (job `test` in .github/workflows/ci.yml). Only for
# CI: three users with a password that is a test value, not a secret.
FROM debian:trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server \
 && rm -rf /var/lib/apt/lists/* \
 && ssh-keygen -A \
 && mkdir -p /run/sshd
# ubtest3 gets a ~/.ssh that belongs to root, so that placing a key there fails.
RUN set -eu; \
    for user in ubtest1 ubtest2 ubtest3; do \
      useradd -m -s /bin/bash "$user"; \
      echo "$user:ub-test-sftp-1" | chpasswd; \
    done; \
    install -d -o root -g root -m 0755 /home/ubtest3/.ssh
COPY sshd_config /etc/ssh/sshd_config.d/ub-test.conf
EXPOSE 22
CMD ["/usr/sbin/sshd", "-D", "-e"]
