Examples of qcow2 heads, made once with QEMU for Windows (qemu-img 11.1.0, from
`winget install --id SoftwareFreedomConservancy.QEMU -e`). Test data only: made-up names, nothing personal.

Commands (run in this folder; Git Bash needs MSYS_NO_PATHCONV=1 for the rebase with an absolute path):

  qemu-img create -f qcow2 -o cluster_size=4k,compat=1.1  v3-empty.qcow2 1M
  qemu-img create -f qcow2 -o cluster_size=4k,compat=0.10 v2-empty.qcow2 1M
  head -c 65536 /dev/zero > base.raw
  qemu-img create -f qcow2 -b base.raw -F raw -o cluster_size=4k over-rel.qcow2
  qemu-img create -f qcow2 -o cluster_size=4k base.qcow2 1M
  qemu-img create -f qcow2 -b base.qcow2 -F qcow2 -o cluster_size=4k over-abs.qcow2
  qemu-img create -f qcow2 -o cluster_size=4k,data_file=ext-data.raw ext-data.qcow2 1M
  qemu-img info --backing-chain --output=json <name>.qcow2 > <name>.info.json      (for all but over-abs)
  # over-abs.info.json was written BEFORE the next command, because after it the base is not found:
  qemu-img rebase -u -f qcow2 -b "/mnt/user/domains/Test VM/base.qcow2" -F qcow2 over-abs.qcow2

So over-abs.info.json still says "base.qcow2" as backing name; the head of over-abs.qcow2 holds the absolute name.

Not made, and why:
- over-noformat.qcow2 (a backing file without the format extension): qemu-img 11.1.0 refuses `rebase -u -b` without -F
  ("backing format must be specified") and `create -b` without -F detects the format and writes the extension anyway.
  The test builds this head with qcow2Header (qcow2.test-helper.ts) instead.
- ext-data.raw (the data file of ext-data.qcow2, 1 MiB) is not committed; the head alone is read.

Checked: no *.info.json holds a path of the machine they were made on (the file names are bare).
Until the probe (vm-probe.yml) compares with qcow2 files of a real server, the reader is checked only against these
and against heads built by qcow2Header.
