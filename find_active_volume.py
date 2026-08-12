"""
Discover the active Teamcenter volume name for each configured server.

This module replaces Find_Volume_InUse.exe for multi-server monitoring.
Volume name is taken from the configured path basename (e.g. DefaultVolume).
If a path is unreachable, the active volume is recorded as UNKNOWN.

Output file format (one line per server):
    SERVER|VOLUME_NAME

Rollback: in collect_volume_data.py / agent_runner / web_runner, uncomment the
old run_find_volume_exe() call and comment out run_find_active_volumes().
"""
import os

BASE_DIR         = os.path.dirname(os.path.abspath(__file__))
DATA_DIR         = os.path.join(BASE_DIR, "data")
CURRENT_VOL_FILE = os.path.join(DATA_DIR, "OUTPUT_Find_Volume_inUse.txt")
PATH_LIST_FILE   = os.path.join(BASE_DIR, "volume_path_list.txt")

os.makedirs(DATA_DIR, exist_ok=True)


def load_server_paths():
    """Return list of {server, path} from volume_path_list.txt."""
    if not os.path.exists(PATH_LIST_FILE):
        raise FileNotFoundError(f"volume_path_list.txt not found at: {PATH_LIST_FILE}")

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
                # Legacy single-path lines → default server label
                server, path = "LAB2", p
            if server and path:
                entries.append({"server": server, "path": path})
    return entries


def discover_active_volumes(rows=None):
    """
    Build active-volume map for each server.

    If `rows` from collect_drives() is provided, use reachability from there.
    Otherwise probe each configured path with os.path.isdir().

    Returns list of {server, volume, reachable}.
    """
    entries = load_server_paths()
    by_server = {}
    if rows:
        for r in rows:
            by_server[r["server"]] = r

    results = []
    for entry in entries:
        server = entry["server"]
        path   = os.path.normpath(entry["path"])
        name   = os.path.basename(path.rstrip("\\/")) or "UNKNOWN"

        if server in by_server:
            reachable = bool(by_server[server].get("reachable", True))
        else:
            try:
                reachable = os.path.isdir(path)
            except OSError:
                reachable = False

        volume = name if reachable else "UNKNOWN"
        results.append({
            "server":    server,
            "volume":    volume,
            "reachable": reachable,
            "path":      path,
        })
        status = "OK" if reachable else "UNREACHABLE"
        print(f"[{status}] {server}: active volume = {volume}")

    return results


def write_active_volumes(results):
    """Write SERVER|VOLUME_NAME lines to OUTPUT_Find_Volume_inUse.txt."""
    with open(CURRENT_VOL_FILE, "w", encoding="utf-8") as f:
        for r in results:
            f.write(f"{r['server']}|{r['volume']}\n")
    print(f"[OK] Active volumes written: {CURRENT_VOL_FILE}")


def run_find_active_volumes(rows=None):
    """Discover and persist active volumes. Returns results list."""
    results = discover_active_volumes(rows=rows)
    write_active_volumes(results)
    return results


def read_active_volumes():
    """
    Parse OUTPUT_Find_Volume_inUse.txt.
    Supports:
      - New format: SERVER|VOLUME
      - Legacy format: single line VOLUME name  → treated as LAB2
    Returns dict {server: volume_name}.
    """
    if not os.path.exists(CURRENT_VOL_FILE):
        return {}

    mapping = {}
    with open(CURRENT_VOL_FILE, "r", encoding="utf-8", errors="ignore") as f:
        lines = [ln.strip() for ln in f if ln.strip()]

    if not lines:
        return {}

    # Legacy single-line volume name (no pipe)
    if len(lines) == 1 and "|" not in lines[0]:
        val = lines[0]
        if val and val != "UNKNOWN":
            mapping["LAB2"] = val
        return mapping

    for line in lines:
        if "|" not in line:
            continue
        server, volume = line.split("|", 1)
        server, volume = server.strip(), volume.strip()
        if server:
            mapping[server] = volume if volume else "UNKNOWN"
    return mapping


if __name__ == "__main__":
    print("=" * 60)
    print("  Discovering active TC volumes (multi-server)")
    print("=" * 60)
    run_find_active_volumes()
