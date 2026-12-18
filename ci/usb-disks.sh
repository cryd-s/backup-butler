#!/usr/bin/env bash
# Two disks for the tests of „USB-Platte" (job `test` in .github/workflows/ci.yml): an image of 256 MB formatted as
# NTFS (ntfs-3g) and one as exFAT (exfatprogs), each in a loop device and mounted for the runner's user. Only for CI
# (Linux, sudo). Names the two folders in UB_TEST_NTFS_DIR and UB_TEST_EXFAT_DIR. Both lie in the folder
# $RUNNER_TEMP/ub-mnt/disks, as Unassigned Devices mounts below /mnt/disks: the app takes a USB-Platte only there.
# ci/usb-disk.sh mounts them, and unmounts them again for the test.
set -euo pipefail

: "${RUNNER_TEMP:?RUNNER_TEMP fehlt}"
: "${GITHUB_ENV:?GITHUB_ENV fehlt}"

# One hiccup of a mirror must not fail the job: each step of apt gets a second try after a short pause.
sudo apt-get update -qq || { sleep 15; sudo apt-get update -qq; }
sudo apt-get install -y -qq ntfs-3g exfatprogs || { sleep 15; sudo apt-get install -y -qq ntfs-3g exfatprogs; }

here="$(cd "$(dirname "$0")" && pwd)"

# make_disk <name> <mkfs command…>: an image, its loop device, the file system, a mount for the runner's user.
make_disk() {
  local name="$1"
  shift
  local image="$RUNNER_TEMP/ub-$name.img"
  truncate -s 256M "$image"
  local device
  device="$(sudo losetup --find --show "$image")"
  sudo "$@" "$device" >/dev/null
  bash "$here/usb-disk.sh" mount "$name"
}

make_disk ntfs mkfs.ntfs --fast --force --label UBNTFS
make_disk exfat mkfs.exfat -L UBEXFAT

ntfs_dir="$RUNNER_TEMP/ub-mnt/disks/ntfs"
exfat_dir="$RUNNER_TEMP/ub-mnt/disks/exfat"

# Both must take a file of the runner's user, or the tests would fail for a reason not theirs.
for dir in "$ntfs_dir" "$exfat_dir"; do
  echo probe > "$dir/.ub-probe"
  rm "$dir/.ub-probe"
done

findmnt --noheadings --output TARGET,FSTYPE "$ntfs_dir"
findmnt --noheadings --output TARGET,FSTYPE "$exfat_dir"

{
  echo "UB_TEST_NTFS_DIR=$ntfs_dir"
  echo "UB_TEST_EXFAT_DIR=$exfat_dir"
} >> "$GITHUB_ENV"
