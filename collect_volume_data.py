"""
Step 1 of Volume Health Analysis Agent.

- Reads server|path entries from volume_path_list.txt
- For each path:
    used_gb  = used space on the host drive (local or UNC share root)
    total_gb = total capacity of the host drive
    free_gb  = free space on the host drive
    percent  = host drive usage %
    reachable = False when the path/share cannot be accessed
- Writes results to VOLUME_USAGE_REPORT.txt and appends to output_usage_history.txt
- Discovers active TC volume per server via find_active_volume.py
  (Find_Volume_InUse.exe call is kept commented for easy rollback)
"""
import os
import subprocess
import time
import configparser
import psutil

BASE_DIR         = os.path.dirname(os.path.abspath(__file__))
CONFIG_FILE      = os.path.join(BASE_DIR, "config.ini")
DATA_DIR         = os.path.join(BASE_DIR, "data")
REPORT_FILE      = os.path.join(DATA_DIR, "VOLUME_USAGE_REPORT.txt")
HISTORY_FILE     = os.path.join(DATA_DIR, "output_usage_history.txt")
CURRENT_VOL_FILE = os.path.join(DATA_DIR, "OUTPUT_Find_Volume_inUse.txt")
PATH_LIST_FILE   = os.path.join(BASE_DIR, "volume_path_list.txt")

os.makedirs(DATA_DIR, exist_ok=True)


def _load_config():
    cfg = configparser.ConfigParser()
    cfg.read(CONFIG_FILE, encoding="utf-8")
    return cfg


def bytes_to_gb(b):
    return round(b / (1024 ** 3), 2)


# ---- Volume path list -------------------------------------------------------

def load_volume_paths():
    """
    Return list of {server, path} from volume_path_list.txt.
    Supports:
      SERVER|PATH   (preferred)
      PATH          (legacy → server defaults to LAB2)
    """
    if not os.path.exists(PATH_LIST_FILE):
        raise FileNotFoundError(
            f"volume_path_list.txt not found at: {PATH_LIST_FILE}"
        )
    entries = []
    with open(PATH_LIST_FILE, "r", encoding="utf-8") as f:
        for line in f:
            p = line.strip()
            if not p or p.startswith("#"):
                continue
            if "|" in p:
                server, path = p.split("|", 1)
                server, path = server.strip(), path.strip()
            else:
                server, path = "LAB2", p
            if server and path:
                entries.append({"server": server, "path": path})
    return entries


# ---- Drive root for a path --------------------------------------------------

def _drive_root(path):
    """
    Return the drive / UNC share root for a path.
    Windows local : C:\\Jagadish\\volumes\\DefaultVolume  →  C:\\
    Windows UNC   : \\\\server\\d$\\PLM\\...              →  \\\\server\\d$
    POSIX         : /mnt/tc/volumes/DefaultVolume         →  /
    """
    abs_path = os.path.abspath(path)
    drive, _ = os.path.splitdrive(abs_path)
    if drive:
        # UNC share root has no trailing slash from splitdrive
        if drive.startswith("\\\\") or drive.startswith("//"):
            return drive
        return drive + os.sep
    return os.sep


def _unreachable_row(server, vol_path, name):
    return {
        "server":     server,
        "name":       name,
        "device":     _drive_root(vol_path) if vol_path else "",
        "mountpoint": vol_path,
        "fstype":     "",
        "total_gb":   None,
        "used_gb":    None,
        "free_gb":    None,
        "percent":    None,
        "reachable":  False,
    }


# ---- Collect volume data ----------------------------------------------------

def collect_drives():
    """
    For each SERVER|PATH in volume_path_list.txt collect host-drive stats.
    Unreachable paths are still returned with reachable=False so the
    dashboard can show them as present-but-unreachable.
    """
    entries = load_volume_paths()
    rows    = []

    for entry in entries:
        server     = entry["server"]
        vol_path   = os.path.normpath(entry["path"])
        name       = os.path.basename(vol_path.rstrip("\\/")) or vol_path
        drive_root = _drive_root(vol_path)

        # Probe path existence first (especially important for UNC)
        try:
            path_ok = os.path.isdir(vol_path) or os.path.exists(drive_root)
        except OSError as e:
            print(f"[WARN] {server}: cannot access {vol_path}: {e}")
            rows.append(_unreachable_row(server, vol_path, name))
            continue

        if not path_ok:
            print(f"[WARN] {server}: path unreachable — {vol_path}")
            rows.append(_unreachable_row(server, vol_path, name))
            continue

        try:
            disk = psutil.disk_usage(drive_root)
        except (OSError, PermissionError) as e:
            print(f"[WARN] {server}: could not read drive stats for {drive_root}: {e}")
            rows.append(_unreachable_row(server, vol_path, name))
            continue

        fstype = ""
        try:
            for part in psutil.disk_partitions(all=True):
                p_root = _drive_root(part.mountpoint or part.device)
                if os.path.normcase(p_root) == os.path.normcase(drive_root):
                    fstype = part.fstype
                    break
        except Exception:
            pass
        if not fstype and (drive_root.startswith("\\\\") or drive_root.startswith("//")):
            fstype = "UNC"

        rows.append({
            "server":     server,
            "name":       name,
            "device":     drive_root,
            "mountpoint": vol_path,
            "fstype":     fstype,
            "total_gb":   bytes_to_gb(disk.total),
            "used_gb":    bytes_to_gb(disk.used),
            "free_gb":    bytes_to_gb(disk.free),
            "percent":    round(disk.percent, 2),
            "reachable":  True,
        })

        print(
            f"[OK] {server}/{name}: {disk.percent}% used  "
            f"({bytes_to_gb(disk.used)}G / {bytes_to_gb(disk.total)}G)  "
            f"drive: {drive_root}"
        )

    return rows


def write_report(rows):
    header1 = (
        "Server | Drive | Total (GB) | Used (GB) | % Usage | Free (GB) | "
        "Filesystem | Mountpoint | Reachable"
    )
    header2 = "-" * len(header1)
    with open(REPORT_FILE, "w", encoding="utf-8") as f:
        f.write(header1 + "\n")
        f.write(header2 + "\n")
        for r in rows:
            if r.get("reachable", True) and r.get("percent") is not None:
                f.write(
                    f"{r['server']} | {r['name']} | {r['total_gb']}G | {r['used_gb']}G | "
                    f"{r['percent']}% | {r['free_gb']}G | {r['fstype']} | "
                    f"{r['mountpoint']} | yes\n"
                )
            else:
                f.write(
                    f"{r['server']} | {r['name']} | — | — | — | — | — | "
                    f"{r['mountpoint']} | no\n"
                )
    print(f"[OK] Volume report written: {REPORT_FILE}")


def append_history(rows):
    ts = time.strftime("%d-%b-%Y %H:%M")
    with open(HISTORY_FILE, "a", encoding="utf-8") as f:
        for r in rows:
            if not r.get("reachable", True) or r.get("percent") is None:
                continue
            # Key includes server so LAB1/LAB2 series stay distinct
            label = f"{r['server']}/{r['name']}"
            f.write(f"{ts}|{label}|{r['percent']}%\n")
    print(f"[OK] History updated: {HISTORY_FILE}")


# ---- Teamcenter active-volume discovery ------------------------------------

def run_find_volume_exe():
    """
    LEGACY: Find_Volume_InUse.exe discovery (single-host).
    Kept for rollback — comment/uncomment the call sites below to switch.
    """
    cfg          = _load_config()
    exe_path     = cfg.get("paths", "find_volume_exe",    fallback="")
    exe_output   = cfg.get("paths", "find_volume_output", fallback="")
    tc_user      = cfg.get("teamcenter", "tc_user",       fallback="")
    tc_password  = cfg.get("teamcenter", "tc_password",   fallback="")
    tc_group     = cfg.get("teamcenter", "tc_group",      fallback="")

    if not exe_path or not os.path.exists(exe_path):
        print(f"[WARN] Find_Volume_InUse.exe not found at: {exe_path}")
        print("       Skipping active-volume discovery. Update config.ini [paths] find_volume_exe.")
        _write_current_volume("UNKNOWN")
        return None

    cmd = [exe_path, f"-u={tc_user}", f"-p={tc_password}", f"-g={tc_group}"]
    print("[...] Running Find_Volume_InUse.exe ...")

    try:
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
        if result.returncode != 0:
            err = (result.stderr or result.stdout or "").strip()
            print(f"[WARN] Find_Volume_InUse.exe exited with code {result.returncode}: {err}")
    except subprocess.TimeoutExpired:
        print("[WARN] Find_Volume_InUse.exe timed out after 120s.")
    except Exception as e:
        print(f"[WARN] Find_Volume_InUse.exe error: {e}")

    volume_name = _read_exe_output(exe_output)
    _write_current_volume(volume_name or "UNKNOWN")

    if volume_name:
        print(f"[OK] Current TC volume: {volume_name}")
    return volume_name


def _read_exe_output(path):
    if path and os.path.exists(path):
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            line = f.readline().strip()
            return line if line else None
    return None


def _write_current_volume(name):
    with open(CURRENT_VOL_FILE, "w", encoding="utf-8") as f:
        f.write(name + "\n")


def run_find_active_volumes(rows=None):
    """Multi-server active volume discovery (new)."""
    from find_active_volume import run_find_active_volumes as _run
    return _run(rows=rows)


# ---- Entry point -----------------------------------------------------------

if __name__ == "__main__":
    print("=" * 60)
    print("  Step 1: Collecting volume directory data")
    print("=" * 60)

    try:
        rows = collect_drives()
    except FileNotFoundError as e:
        print(f"[ERROR] {e}")
        raise SystemExit(1)

    if not rows:
        print("[WARN] No volume paths found in volume_path_list.txt.")
    else:
        write_report(rows)
        append_history(rows)
        print(f"[OK] {len(rows)} volume(s) collected.")

    print()
    print("=" * 60)
    print("  Step 1b: Discovering active Teamcenter volume")
    print("=" * 60)
    # --- ROLLBACK: uncomment the next line and comment the new call below ---
    # run_find_volume_exe()
    run_find_active_volumes(rows=rows)
