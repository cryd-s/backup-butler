# Samba server for the tests of „NAS oder PC im Heimnetz" (job `test` in .github/workflows/ci.yml). Only for CI: users
# with passwords that are test values, not secrets; a writable share `backup` and a read-only share `nurlesen` for
# `ubsmb`, and a writable share `sonder` for `ubsmb2`, whose password (in the file sonder-passwort, twice, as smbpasswd
# reads it) has a space at the start, quotes, #, =, a backslash and umlauts (Review Focus 4 of the plan).
# For a target without login (Etappe 10): smb-gast.conf, read by a second container of this image, with the shares
# `offen` (guests write), `offenlesen` (guests read) and `zu` (no guests). The folders of `offen` and `offenlesen`
# belong to the guest account `nobody`, the folder of `zu` to `ubsmb`.
FROM alpine:3.22
COPY sonder-passwort /tmp/sonder-passwort
RUN apk add --no-cache samba \
 && adduser -D -H -s /sbin/nologin ubsmb \
 && printf 'ub-test-smb-1\nub-test-smb-1\n' | smbpasswd -a -s ubsmb \
 && adduser -D -H -s /sbin/nologin ubsmb2 \
 && smbpasswd -a -s ubsmb2 < /tmp/sonder-passwort \
 && rm /tmp/sonder-passwort \
 && install -d -o ubsmb -g ubsmb -m 0755 /srv/backup \
 && install -d -o ubsmb -g ubsmb -m 0755 /srv/nurlesen \
 && install -d -o ubsmb2 -g ubsmb2 -m 0755 /srv/sonder \
 && install -d -o nobody -g nobody -m 0755 /srv/offen \
 && install -d -o nobody -g nobody -m 0755 /srv/offenlesen \
 && install -d -o ubsmb -g ubsmb -m 0755 /srv/zu
COPY smb.conf /etc/samba/smb.conf
COPY smb-gast.conf /etc/samba/smb-gast.conf
EXPOSE 445
CMD ["smbd", "--foreground", "--no-process-group", "--debug-stdout"]
