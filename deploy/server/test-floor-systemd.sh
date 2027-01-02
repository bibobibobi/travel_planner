#!/bin/bash
# Run only on a disposable Linux test host, never on the production host.
set -euo pipefail
if (( EUID != 0 || $# != 1 )); then echo 'Usage: sudo bash test-floor-systemd.sh REPOSITORY' >&2; exit 2; fi
repo=$(realpath -e -- "$1")
source_file="$repo/deploy/server/release_policy.py"
[[ -f "$source_file" && ! -L "$source_file" ]] || exit 2
work=$(mktemp -d /run/travel-floor-test.XXXXXXXX)
[[ "$work" =~ ^/run/travel-floor-test\.[A-Za-z0-9]+$ ]] || exit 2
suffix=${work##*.}
unit="travel-floor-test-${suffix}.service"
cleanup() {
    systemctl stop "$unit" >/dev/null 2>&1 || true
    if [[ "$work" =~ ^/run/travel-floor-test\.[A-Za-z0-9]+$ ]]; then rm -rf -- "$work"; fi
}
trap cleanup EXIT
mkdir -p "$work/config" "$work/runtime" "$work/app/deployment-state" "$work/app/releases/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
chmod 0700 "$work" "$work/config" "$work/runtime" "$work/app/deployment-state"
policy="$work/config/release-policy.json"
release="$work/app/releases/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
printf '%s\n' 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' > "$release/REVISION"
printf 'REVISION=%s\nSHA256=%s\n' 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' > "$release/.release-ready"
ln -s releases/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa "$work/app/current"
printf '{"current":"%s","previous":null,"transaction":null}\n' 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' > "$work/app/deployment-state/deployment-state.json"
chmod 0600 "$work/app/deployment-state/deployment-state.json"
python3 - "$source_file" "$work" <<'PY'
from pathlib import Path
import sys
source = Path(sys.argv[1]).read_text(encoding='utf-8')
work = Path(sys.argv[2])
source = source.replace("Path('/etc/travel-deploy/release-policy.json')", f'Path({str(work / "config/release-policy.json")!r})')
source = source.replace("Path('/opt/travel-app')", f'Path({str(work / "app")!r})')
source = source.replace("Path('/run/travel-deploy/restart-permit.json')", f'Path({str(work / "runtime/restart-permit.json")!r})')
if any(path in source for path in ("Path('/opt/travel-app')", "Path('/etc/travel-deploy/release-policy.json')", "Path('/run/travel-deploy/restart-permit.json')")):
    raise SystemExit('unable to isolate guard')
(work / 'guard.py').write_text(source, encoding='utf-8')
PY
write_policy() {
    printf '{"version":1,"approved":{"%s":"%s"}}\n' 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' > "$policy"
    chmod 0600 "$policy"
}
run_guard() {
    systemd-run --quiet --wait --collect --unit="$unit" --property=Type=oneshot \
        --property="ExecStartPre=/usr/bin/python3 -I -B $work/guard.py --check-current" /usr/bin/true >/dev/null 2>&1
}
write_policy
run_guard || { echo 'Approved release rejected' >&2; exit 1; }
for pending in history-pending.json lifecycle-pending.json; do
    touch "$work/app/deployment-state/$pending"
    if run_guard; then echo 'Unfinished lifecycle operation allowed' >&2; exit 1; fi
    rm -f -- "$work/app/deployment-state/$pending"
done
printf '{"current":"%s","previous":null,"transaction":{"old":"%s","new":"%s","restart_uncertain":true}}\n' 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' 'cccccccccccccccccccccccccccccccccccccccc' > "$work/app/deployment-state/deployment-state.json"
if run_guard; then echo 'Pending transaction started without permit' >&2; exit 1; fi
start=$(python3 - "$work/guard.py" "$$" <<'PY'
import runpy
import sys
guard = runpy.run_path(sys.argv[1])
print(guard['process_start'](int(sys.argv[2])))
PY
)
printf '{"revision":"%s","pid":%s,"start":%s}\n' 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' "$$" "$start" > "$work/runtime/restart-permit.json"
chmod 0600 "$work/runtime/restart-permit.json"
run_guard || { echo 'Live controlled restart was rejected' >&2; exit 1; }
rm -f -- "$work/runtime/restart-permit.json"
printf '{"current":"%s","previous":null,"transaction":null}\n' 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' > "$work/app/deployment-state/deployment-state.json"
rm -f -- "$policy"
if run_guard; then echo 'Missing policy allowed' >&2; exit 1; fi
printf '%s\n' '{bad' > "$policy"; chmod 0600 "$policy"
if run_guard; then echo 'Corrupt policy allowed' >&2; exit 1; fi
write_policy; chmod 0644 "$policy"
if run_guard; then echo 'Unsafe policy permissions allowed' >&2; exit 1; fi
write_policy
rm -f -- "$work/app/current"
unapproved="$work/app/releases/cccccccccccccccccccccccccccccccccccccccc"
mkdir -p "$unapproved"
printf '%s\n' 'cccccccccccccccccccccccccccccccccccccccc' > "$unapproved/REVISION"
printf 'REVISION=%s\nSHA256=%s\n' 'cccccccccccccccccccccccccccccccccccccccc' 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd' > "$unapproved/.release-ready"
ln -s releases/cccccccccccccccccccccccccccccccccccccccc "$work/app/current"
printf '{"current":"%s","previous":null,"transaction":null}\n' 'cccccccccccccccccccccccccccccccccccccccc' > "$work/app/deployment-state/deployment-state.json"
if run_guard; then echo 'Unapproved release allowed' >&2; exit 1; fi
echo 'FLOOR_SYSTEMD_GUARD_OK'
