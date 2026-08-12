import os
import sys
import time

from dotenv import load_dotenv
from flask import Flask, render_template, jsonify, request

load_dotenv(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env"))

BASE_DIR  = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR  = os.path.join(BASE_DIR, "data")
sys.path.insert(0, BASE_DIR)

REPORT_FILE      = os.path.join(DATA_DIR, "VOLUME_USAGE_REPORT.txt")
HISTORY_FILE     = os.path.join(DATA_DIR, "output_usage_history.txt")
HEALTH_FILE      = os.path.join(DATA_DIR, "OUTPUT_health_report.txt")
CURRENT_VOL_FILE = os.path.join(DATA_DIR, "OUTPUT_Find_Volume_inUse.txt")
SWITCH_LOG_FILE      = os.path.join(DATA_DIR, "OUTPUT_switch_log.txt")
SWITCH_HISTORY_FILE  = os.path.join(DATA_DIR, "OUTPUT_switch_history.txt")
AGENT_SUMMARY_FILE   = os.path.join(DATA_DIR, "OUTPUT_agent_summary.txt")

THRESHOLD_CRITICAL = 90
THRESHOLD_MODERATE = 60

app = Flask(__name__)
app.secret_key = "vha_secret_2025"


# ---------- helpers ----------------------------------------------------------

def _parse_report():
    """Parse volume report; supports new multi-server and legacy formats."""
    drives = []
    if not os.path.exists(REPORT_FILE):
        return drives
    with open(REPORT_FILE, "r", encoding="utf-8") as f:
        lines = f.readlines()
    if len(lines) < 3:
        return drives

    header = lines[0].lower()
    has_server = "server" in header.split("|")[0] if "|" in header else False

    for line in lines[2:]:
        parts = [p.strip() for p in line.split("|")]
        try:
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


def _classify(percent):
    if percent is None:
        return "unreachable"
    if percent >= THRESHOLD_CRITICAL:
        return "critical"
    if percent >= THRESHOLD_MODERATE:
        return "moderate"
    return "healthy"


def _read_active_map():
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


def _filter_server(drives, server):
    if not server or server.lower() == "all":
        return drives
    return [d for d in drives if d.get("server") == server]


def _enrich(drives, active_map=None):
    active_map = active_map if active_map is not None else _read_active_map()
    for d in drives:
        d["status"] = _classify(d["percent"])
        d["is_current_tc_vol"] = (
            d.get("reachable", True)
            and active_map.get(d.get("server")) == d["name"]
        )
        d["label"] = f"{d.get('server', '?')} / {d['name']}"
    return drives


def _server_list(drives):
    seen = []
    for d in drives:
        s = d.get("server")
        if s and s not in seen:
            seen.append(s)
    return seen


# ---------- page routes ------------------------------------------------------

@app.route("/")
def index():
    return render_template("main.html")


@app.route("/home")
def load_home():
    return render_template("home.html")


# ---------- data API routes --------------------------------------------------

@app.route("/get_servers")
def get_servers():
    drives = _parse_report()
    servers = _server_list(drives)
    if not servers:
        # Fall back to configured list even before first successful collect
        try:
            from find_active_volume import load_server_paths
            servers = [e["server"] for e in load_server_paths()]
        except Exception:
            servers = ["LAB2", "LAB1"]
    return jsonify({"servers": servers, "default": servers[0] if servers else "LAB2"})


@app.route("/get_all_drives")
def get_all_drives():
    """Always returns ALL servers' volumes (inventory view)."""
    drives = _enrich(_parse_report())
    return jsonify({"drives": drives, "servers": _server_list(drives)})


@app.route("/get_critical_drive")
def get_critical_drive():
    """Most-used drive for the selected server (or all)."""
    server = request.args.get("server")
    drives = [d for d in _parse_report() if d.get("reachable", True) and d.get("percent") is not None]
    drives = _filter_server(drives, server)
    if not drives:
        return jsonify({"drive": None})
    worst = max(drives, key=lambda d: d["percent"])
    worst["status"] = _classify(worst["percent"])
    worst["label"] = f"{worst.get('server', '?')} / {worst['name']}"
    return jsonify({"drive": worst})


@app.route("/get_current_volume")
def get_current_volume():
    """Active Teamcenter volume for the selected server (or first available)."""
    server = request.args.get("server")
    active_map = _read_active_map()
    drives = _parse_report()

    if server:
        current = active_map.get(server)
        vol_data = next(
            (d for d in drives if d.get("server") == server and d["name"] == current),
            next((d for d in drives if d.get("server") == server), None),
        )
    else:
        # Return all servers' active volumes
        items = []
        for srv, vol in active_map.items():
            vol_data = next(
                (d for d in drives if d.get("server") == srv and d["name"] == vol),
                next((d for d in drives if d.get("server") == srv), None),
            )
            items.append(_volume_payload(srv, vol, vol_data))
        return jsonify({"volumes": items, "active_map": active_map})

    return jsonify(_volume_payload(server, current, vol_data))


def _volume_payload(server, current, vol_data):
    reachable = bool(vol_data and vol_data.get("reachable", True) and vol_data.get("percent") is not None)
    return {
        "server":     server,
        "name":       current or (vol_data["name"] if vol_data else "UNKNOWN"),
        "found":      reachable,
        "reachable":  reachable if vol_data else False,
        "percent":    vol_data["percent"]  if reachable else None,
        "used_gb":    vol_data["used_gb"]  if reachable else None,
        "total_gb":   vol_data["total_gb"] if reachable else None,
        "free_gb":    vol_data["free_gb"]  if reachable else None,
        "mountpoint": vol_data["mountpoint"] if vol_data else None,
        "status":     _classify(vol_data["percent"]) if vol_data else "unknown",
    }


@app.route("/get_available_drives")
def get_available_drives():
    server = request.args.get("server")
    active_map = _read_active_map()
    drives = _enrich(_parse_report(), active_map)
    drives = _filter_server(drives, server)

    available = [
        d for d in drives
        if d.get("reachable", True)
        and d.get("percent") is not None
        and d["percent"] < THRESHOLD_MODERATE
        and not d.get("is_current_tc_vol")
    ]
    status = (
        "Action Required — Sufficient free drives not available"
        if len(available) < 1
        else "Sufficient drives available"
    )
    return jsonify({"drives": available, "status": status})


@app.route("/get_drive_category_counts")
def get_drive_category_counts():
    server = request.args.get("server")
    drives = _filter_server(_parse_report(), server)
    high     = sum(1 for d in drives if d.get("percent") is not None and d["percent"] >= THRESHOLD_CRITICAL)
    moderate = sum(1 for d in drives if d.get("percent") is not None and THRESHOLD_MODERATE <= d["percent"] < THRESHOLD_CRITICAL)
    healthy  = sum(1 for d in drives if d.get("percent") is not None and d["percent"] < THRESHOLD_MODERATE)
    unreachable = sum(1 for d in drives if not d.get("reachable", True) or d.get("percent") is None)
    return jsonify({
        "high": high,
        "moderate": moderate,
        "healthy": healthy,
        "unreachable": unreachable,
    })


@app.route("/get_health_report")
def get_health_report():
    content = ""
    if os.path.exists(HEALTH_FILE):
        with open(HEALTH_FILE, "r", encoding="utf-8", errors="ignore") as f:
            content = f.read()
    return jsonify({"data": content or "Health report not found. Run run_analysis.bat first."})


@app.route("/get_switch_log")
def get_switch_log():
    """Contents of the last volume-switch execution log."""
    if not os.path.exists(SWITCH_LOG_FILE):
        return jsonify({"data": "", "exists": False})
    with open(SWITCH_LOG_FILE, "r", encoding="utf-8", errors="ignore") as f:
        content = f.read()
    return jsonify({"data": content, "exists": True})


@app.route("/get_switch_history")
def get_switch_history():
    """Full history of all past volume switches, oldest first."""
    if not os.path.exists(SWITCH_HISTORY_FILE):
        return jsonify({"data": "", "exists": False})
    with open(SWITCH_HISTORY_FILE, "r", encoding="utf-8", errors="ignore") as f:
        content = f.read()
    return jsonify({"data": content, "exists": True})


@app.route("/get_last_update")
def get_last_update():
    target = HEALTH_FILE if os.path.exists(HEALTH_FILE) else REPORT_FILE
    if not os.path.exists(target):
        return jsonify({"last_update": "N/A"})
    mod_time  = os.path.getmtime(target)
    formatted = time.strftime("%d-%b-%Y %I:%M %p", time.localtime(mod_time))
    return jsonify({"last_update": formatted})


@app.route("/get_usage_history")
def get_usage_history():
    server = request.args.get("server")
    if not os.path.exists(HISTORY_FILE):
        return jsonify({"data": ""})
    with open(HISTORY_FILE, "r", encoding="utf-8", errors="ignore") as f:
        content = f.read()
    if server and server.lower() != "all":
        filtered = []
        for line in content.splitlines():
            parts = [p.strip() for p in line.split("|")]
            if len(parts) < 3:
                continue
            drive_key = parts[1]
            # New format: SERVER/NAME  — legacy: NAME only
            if drive_key.startswith(server + "/") or drive_key == server:
                filtered.append(line)
            elif "/" not in drive_key and server == "LAB2":
                # Legacy history lines without server prefix belong to LAB2
                filtered.append(line)
        content = "\n".join(filtered)
    return jsonify({"data": content})


@app.route("/collect_volume_data", methods=["POST"])
def collect_volume_data():
    """Collect fresh volume data independently of run_analysis.bat."""
    try:
        import collect_volume_data as cvd
        rows = cvd.collect_drives()
        if not rows:
            return jsonify({"ok": False, "error": "No volume paths found in volume_path_list.txt"})
        cvd.write_report(rows)
        cvd.append_history(rows)
        # --- ROLLBACK: uncomment exe call and comment the new call below ---
        # cvd.run_find_volume_exe()
        cvd.run_find_active_volumes(rows=rows)
        return jsonify({"ok": True, "volumes": len(rows)})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@app.route("/switch_volume", methods=["POST"])
def switch_volume_api():
    """
    Manually trigger a volume switch via switch_volume.py.
    Body JSON: { "current": "<vol>", "next": "<vol>", "server": "LAB2" }
    """
    data = request.get_json(silent=True) or {}
    current = (data.get("current") or "").strip()
    next_vol = (data.get("next") or "").strip()
    if not current or not next_vol:
        return jsonify({"ok": False, "error": "Both 'current' and 'next' volume names are required."}), 400
    try:
        from switch_volume import switch_volume as do_switch
        success, log_text = do_switch(current, next_vol)
        return jsonify({"ok": success, "log": log_text})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@app.route("/get_agent_summary")
def get_agent_summary():
    """Latest AI-generated health summary from agent_runner.py."""
    if not os.path.exists(AGENT_SUMMARY_FILE):
        return jsonify({"data": "", "exists": False})
    with open(AGENT_SUMMARY_FILE, "r", encoding="utf-8", errors="ignore") as f:
        content = f.read()
    return jsonify({"data": content, "exists": True})


@app.route("/run_agent_summary", methods=["POST"])
def run_agent_summary():
    """Run the Claude agent and return the generated summary."""
    try:
        from agent_runner import run_agent
        summary = run_agent()
        return jsonify({"ok": True, "summary": summary})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@app.route("/get_alert_message")
def get_alert_message():
    server = request.args.get("server")
    drives = _filter_server(_parse_report(), server)
    active_map = _read_active_map()
    critical = [
        d for d in drives
        if d.get("percent") is not None and d["percent"] >= THRESHOLD_CRITICAL
    ]
    unreachable = [d for d in drives if not d.get("reachable", True)]

    if unreachable and not critical:
        names = ", ".join(f"{d['server']}/{d['name']}" for d in unreachable)
        return jsonify({
            "message": f"UNREACHABLE: {names} — server present in config but connection failed.",
            "type": "warning",
        })

    if not critical:
        return jsonify({"message": "", "type": "none"})

    names = ", ".join(f"{d.get('server', '?')}/{d['name']}" for d in critical)

    for d in critical:
        active = active_map.get(d.get("server"))
        if active == d["name"]:
            msg = (
                f"CRITICAL: Active TC volume '{d['server']}/{active}' is at {d['percent']}% — "
                "a volume switch has been / may be attempted. Check the Switch Log for results."
            )
            return jsonify({"message": msg, "type": "switch"})

    msg = (
        f"WARNING: {len(critical)} volume(s) at or above {THRESHOLD_CRITICAL}% — {names}. "
        "Immediate action required."
    )
    return jsonify({"message": msg, "type": "warning"})


if __name__ == "__main__":
    app.run(debug=True, port=5001)
