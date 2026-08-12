"""
Step 2 of Volume Health Analysis Agent.

- Reads VOLUME_USAGE_REPORT.txt and OUTPUT_Find_Volume_inUse.txt
- Evaluates drive health against thresholds
- If the current active TC volume is at/above critical threshold AND a
  healthier volume exists, invokes switch_volume.py to reassign all groups
- Writes a formatted execution report to data/OUTPUT_health_report.txt
"""
import os
import time
import configparser

BASE_DIR    = os.path.dirname(os.path.abspath(__file__))
CONFIG_FILE = os.path.join(BASE_DIR, "config.ini")
DATA_DIR    = os.path.join(BASE_DIR, "data")
REPORT_FILE      = os.path.join(DATA_DIR, "VOLUME_USAGE_REPORT.txt")
CURRENT_VOL_FILE = os.path.join(DATA_DIR, "OUTPUT_Find_Volume_inUse.txt")
OUTPUT_FILE      = os.path.join(DATA_DIR, "OUTPUT_health_report.txt")

os.makedirs(DATA_DIR, exist_ok=True)


def _load_config():
    cfg = configparser.ConfigParser()
    cfg.read(CONFIG_FILE, encoding="utf-8")
    return cfg


def _threshold(key, default):
    cfg = _load_config()
    try:
        return int(cfg.get("thresholds", key))
    except Exception:
        return default


THRESHOLD_CRITICAL = _threshold("critical", 90)
THRESHOLD_MODERATE = _threshold("moderate", 60)


# ---- Parsers ---------------------------------------------------------------

def parse_report():
    """
    Parse VOLUME_USAGE_REPORT.txt.
    Supports new format (Server | Drive | ... | Reachable) and legacy
    (Drive | Total | ... | Mountpoint).
    """
    if not os.path.exists(REPORT_FILE):
        raise FileNotFoundError(
            f"Volume report not found: {REPORT_FILE}\nRun collect_volume_data.py first."
        )
    drives = []
    with open(REPORT_FILE, "r", encoding="utf-8") as f:
        lines = f.readlines()

    if len(lines) < 3:
        return drives

    header = lines[0].lower()
    has_server = "server" in header.split("|")[0] if "|" in header else False

    for line in lines[2:]:
        parts = [p.strip() for p in line.split("|")]
        if has_server:
            if len(parts) < 9:
                continue
            server, name = parts[0], parts[1]
            total_gb, used_gb, pct_raw, free_gb = parts[2], parts[3], parts[4], parts[5]
            fstype, mountpoint, reachable_raw = parts[6], parts[7], parts[8]
            reachable = reachable_raw.lower() in ("yes", "true", "1")
        else:
            if len(parts) < 7:
                continue
            server = "LAB2"
            name = parts[0]
            total_gb, used_gb, pct_raw, free_gb = parts[1], parts[2], parts[3], parts[4]
            fstype, mountpoint = parts[5], parts[6]
            reachable = pct_raw not in ("—", "-", "")

        try:
            if not reachable or pct_raw in ("—", "-", ""):
                percent = None
            else:
                percent = float(pct_raw.replace("%", ""))
            drives.append({
                "server":     server,
                "name":       name,
                "total_gb":   total_gb if reachable else None,
                "used_gb":    used_gb if reachable else None,
                "percent":    percent,
                "free_gb":    free_gb if reachable else None,
                "fstype":     fstype if reachable else "",
                "mountpoint": mountpoint,
                "reachable":  reachable,
            })
        except ValueError:
            continue
    return drives


def read_current_volume(server=None):
    """
    Read active TC volume.
    - If server is given, return that server's volume name (or None).
    - If server is None, return the first known volume (legacy) or a dict
      when multiple servers are present — callers should prefer
      read_active_volume_map().
    """
    mapping = read_active_volume_map()
    if server:
        val = mapping.get(server)
        return val if val and val != "UNKNOWN" else None
    if not mapping:
        return None
    if len(mapping) == 1:
        val = next(iter(mapping.values()))
        return val if val and val != "UNKNOWN" else None
    # Multi-server without filter: prefer LAB2, else first
    for key in ("LAB2", "LAB1"):
        if key in mapping and mapping[key] not in (None, "", "UNKNOWN"):
            return mapping[key]
    val = next(iter(mapping.values()))
    return val if val and val != "UNKNOWN" else None


def read_active_volume_map():
    """Return {server: volume_name} from OUTPUT_Find_Volume_inUse.txt."""
    try:
        from find_active_volume import read_active_volumes
        return read_active_volumes()
    except Exception:
        pass

    if not os.path.exists(CURRENT_VOL_FILE):
        return {}
    with open(CURRENT_VOL_FILE, "r", encoding="utf-8", errors="ignore") as f:
        lines = [ln.strip() for ln in f if ln.strip()]
    if not lines:
        return {}
    if len(lines) == 1 and "|" not in lines[0]:
        return {"LAB2": lines[0]} if lines[0] != "UNKNOWN" else {}
    mapping = {}
    for line in lines:
        if "|" not in line:
            continue
        server, volume = line.split("|", 1)
        mapping[server.strip()] = volume.strip()
    return mapping


# ---- Classification --------------------------------------------------------

def classify(percent):
    if percent is None:
        return "UNREACHABLE"
    if percent >= THRESHOLD_CRITICAL:
        return "CRITICAL"
    if percent >= THRESHOLD_MODERATE:
        return "MODERATE"
    return "HEALTHY"


# ---- Volume switch decision ------------------------------------------------

def _find_next_volume(drives, current_name, server=None):
    """
    Return the healthiest reachable drive below critical that is not current.
    Prefer candidates on the same server when server is provided; fall back
    to any reachable healthier volume.
    """
    def _ok(d):
        return (
            d.get("reachable", True)
            and d.get("percent") is not None
            and d["name"] != current_name
            and d["percent"] < THRESHOLD_CRITICAL
        )

    same_server = [
        d for d in drives
        if _ok(d) and (server is None or d.get("server") == server)
    ]
    pool = same_server or [d for d in drives if _ok(d)]
    if not pool:
        return None
    return min(pool, key=lambda d: d["percent"])


def maybe_switch(drives, current_name, server=None):
    """
    If the current volume is at or above critical, find the next best volume
    and invoke switch_volume.py.
    Returns (switched: bool, next_volume_name: str|None, log_text: str).
    """
    if not current_name:
        return False, None, "  [SKIP] Active TC volume unknown - skipping switch check."

    candidates = [
        d for d in drives
        if d["name"] == current_name and d.get("reachable", True)
        and (server is None or d.get("server") == server)
    ]
    current_drive = candidates[0] if candidates else None

    if current_drive is None:
        return False, None, (
            f"  [SKIP] Volume '{current_name}' not found in drive report - "
            "it may be unreachable or not visible to the collector."
        )

    if classify(current_drive["percent"]) != "CRITICAL":
        return False, None, (
            f"  [OK] Current volume '{current_name}' "
            f"({current_drive.get('server', '?')}) is at {current_drive['percent']}% - "
            "no switch needed."
        )

    next_drive = _find_next_volume(drives, current_name, server=current_drive.get("server"))
    if not next_drive:
        return False, None, (
            f"  [WARN] Current volume '{current_name}' is CRITICAL at "
            f"{current_drive['percent']}% but NO suitable replacement found."
        )

    print(
        f"\n[ACTION] Volume '{current_name}' is at {current_drive['percent']}% "
        f"- switching to '{next_drive['name']}' ({next_drive['percent']}%) "
        f"[{next_drive.get('server', '?')}]"
    )

    from switch_volume import switch_volume as do_switch
    success, log_text = do_switch(current_name, next_drive["name"])
    return True, next_drive["name"], log_text


# ---- Report builder --------------------------------------------------------

def build_report(drives, current_name, switched, next_vol, switch_note, active_map=None):
    ts  = time.strftime("%d-%b-%Y %I:%M %p")
    sep = "=" * 70

    critical = [d for d in drives if classify(d["percent"]) == "CRITICAL"]
    moderate = [d for d in drives if classify(d["percent"]) == "MODERATE"]
    healthy  = [d for d in drives if classify(d["percent"]) == "HEALTHY"]
    unreachable = [d for d in drives if classify(d["percent"]) == "UNREACHABLE"]

    active_map = active_map or read_active_volume_map()
    active_lines = (
        [f"  Active TC Volume     : {srv} -> {vol}" for srv, vol in active_map.items()]
        if active_map else
        [f"  Active TC Volume     : {current_name or 'UNKNOWN'}"]
    )

    lines = [
        sep,
        "     VOLUME HEALTH ANALYSIS REPORT",
        f"     Generated : {ts}",
        sep,
        "",
        f"  Total Volumes Scanned : {len(drives)}",
        f"  Critical (>= {THRESHOLD_CRITICAL}%)    : {len(critical)}",
        f"  Moderate ({THRESHOLD_MODERATE}-{THRESHOLD_CRITICAL-1}%) : {len(moderate)}",
        f"  Healthy  (<  {THRESHOLD_MODERATE}%)    : {len(healthy)}",
        f"  Unreachable            : {len(unreachable)}",
        "",
    ]
    lines += active_lines

    if switched:
        lines += [
            f"  Volume Switch        : PERFORMED  ({current_name} -> {next_vol})",
            f"  Switch Status        : See OUTPUT_switch_log.txt for details",
        ]
    else:
        lines += [f"  Volume Switch        : {switch_note.strip()}"]

    lines += ["", sep]

    def _drive_block(d, status_msg, action=None):
        marker = ""
        srv = d.get("server", "")
        active_for_server = active_map.get(srv)
        if active_for_server and active_for_server not in ("UNKNOWN", "") and active_for_server == d["name"]:
            marker = " <-- ACTIVE TC VOLUME"
        block = [
            f"  Server    : {srv}",
            f"  Drive     : {d['name']}  ({d['mountpoint']}){marker}",
        ]
        if d.get("reachable", True) and d.get("percent") is not None:
            block += [
                f"  Usage     : {d['percent']}%   Used: {d['used_gb']}   Total: {d['total_gb']}   Free: {d['free_gb']}",
                f"  Status    : {status_msg}",
            ]
        else:
            block += ["  Status    : UNREACHABLE - path present in config but not accessible."]
        if action:
            block.append(f"  Action    : {action}")
        block.append("")
        return block

    if critical:
        lines += ["", "  [!] CRITICAL DRIVES - Immediate Action Required", ""]
        for d in critical:
            lines += _drive_block(
                d,
                f"CRITICAL - at or above {THRESHOLD_CRITICAL}% capacity.",
                "Free up space or expand this volume.",
            )

    if moderate:
        lines += ["", "  [~] MODERATE DRIVES - Monitor Closely", ""]
        for d in moderate:
            lines += _drive_block(
                d,
                f"MODERATE - between {THRESHOLD_MODERATE}% and {THRESHOLD_CRITICAL-1}%.",
                "Plan cleanup or capacity expansion.",
            )

    if healthy:
        lines += ["", "  [OK] HEALTHY DRIVES", ""]
        for d in healthy:
            lines += _drive_block(d, "HEALTHY")

    if unreachable:
        lines += ["", "  [x] UNREACHABLE VOLUMES", ""]
        for d in unreachable:
            lines += _drive_block(d, "UNREACHABLE")

    lines += [sep, "  END OF REPORT", sep]
    return "\n".join(lines)


# ---- Entry point -----------------------------------------------------------

if __name__ == "__main__":
    print("=" * 60)
    print("  Step 2: Analysing volume health")
    print("=" * 60)

    try:
        drives = parse_report()
    except FileNotFoundError as e:
        print(e)
        raise SystemExit(1)

    active_map = read_active_volume_map()
    current_name = read_current_volume()
    print(f"[INFO] Active TC volumes: {active_map or {current_name or 'UNKNOWN'}}")

    # Evaluate switch against the preferred (LAB2) / first active volume
    switched, next_vol, switch_note = maybe_switch(drives, current_name)

    report = build_report(
        drives, current_name, switched, next_vol, switch_note, active_map=active_map
    )

    with open(OUTPUT_FILE, "w", encoding="utf-8") as f:
        f.write(report)

    print(report)
    print(f"\n[OK] Health report written: {OUTPUT_FILE}")
