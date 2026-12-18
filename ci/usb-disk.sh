#!/usr/bin/env bash
# Pulls one disk of ci/usb-disks.sh out or plugs it in again, as Unassigned Devices unmounts and mounts a USB-Platte.
# Only for CI (Linux, sudo); the test of „USB-Platte" (server/src/targets/kinds/usb-disks.int.test.ts) calls it.
#   bash ci/usb-disk.sh unmount ntfs|exfat
#   bash ci/usb-disk.sh mount ntfs|exfat
set -euo pipefail

: "${RUNNER_TEMP:?RUNNER_TEMP fehlt}"

action="${1:-}"
name="${2:-}"
case "$name" in
  ntfs) fstype=ntfs-3g ;;
  exfat) fstype=exfat ;;
  *) echo "Unbekannte Platte: $name" >&2; exit 2 ;;
esac

image="$RUNNER_TEMP/ub-$name.img"
# Below a folder disks, as /mnt/disks on the server: the app takes a USB-Platte only there.
dir="$RUNNER_TEMP/ub-mnt/disks/$name"

case "$action" in
  unmount)
    # Only this disk's file system, not every dirty page of the runner (umount flushes it anyway). A "target is busy"
    # of a file closed a moment ago gets a second try.
    sync -f "$dir"
    sudo umount "$dir" || { sleep 2; sudo umount "$dir"; }
    ;;
  mount)
    device="$(sudo losetup --associated "$image" | cut -d: -f1 | head -n 1)"
    if [ -z "$device" ]; then
      echo "Kein Loop-Gerät für $image" >&2
      exit 1
    fi
    mkdir -p "$dir"
    sudo mount -t "$fstype" -o "uid=$(id -u),gid=$(id -g),umask=022" "$device" "$dir"
    ;;
  *)
    echo "Unbekannte Aktion: $action" >&2
    exit 2
    ;;
esac
