/* ============================================================
   Volume Health Analysis Agent — Dashboard Script
   ============================================================ */

const _dashState = {
    server: localStorage.getItem('vha_selected_server') || '',
    servers: [],
};

const _agentState = {
    open: false,
    fetched: false,
};

const _volumeOverviewState = {
    expanded: false,
    extraCount: 0,
};

const _detailCardState = {
    'switch-log': false,
    'switch-history': false,
};

function selectedServer() {
    return _dashState.server || '';
}

function withServer(url) {
    const s = selectedServer();
    if (!s) return url;
    const sep = url.includes('?') ? '&' : '?';
    return url + sep + 'server=' + encodeURIComponent(s);
}

async function initDashboard() {
    _agentState.open = false;
    _agentState.fetched = false;
    _volumeOverviewState.expanded = false;
    _detailCardState['switch-log'] = false;
    _detailCardState['switch-history'] = false;

    // Collect fresh volume data first, then render all widgets
    await collectVolumeData();
    await loadServerSelector();
    loadSelectedViews();
    // All-servers inventory (not filtered)
    loadAllDrives();
    // Do not fetch / generate AI summary while the insight strip is collapsed
    loadSwitchLog();
    loadSwitchHistory();
}

function loadSelectedViews() {
    loadLastUpdate();
    loadAlertBanner();
    loadKpiStrip();
    // Available Drives section is commented out in the template (kept for later reuse)
    // loadAvailableDrives();
    loadCurrentVolume()
        .catch(e => console.warn('Failed to load active volume:', e))
        .then(() => loadUsageTrend());
}

async function collectVolumeData() {
    try {
        await fetch('/collect_volume_data', { method: 'POST' });
    } catch (e) {
        console.warn('Volume data collection failed:', e);
    }
}

async function loadServerSelector() {
    const sel = document.getElementById('server-select');
    if (!sel) return;
    try {
        const d = await fetch('/get_servers').then(r => r.json());
        _dashState.servers = d.servers || [];
        if (!_dashState.server || !_dashState.servers.includes(_dashState.server)) {
            _dashState.server = d.default || _dashState.servers[0] || '';
        }
        sel.innerHTML = _dashState.servers.map(s =>
            `<option value="${s}" ${_dashState.server === s ? 'selected' : ''}>${s}</option>`
        ).join('');
        localStorage.setItem('vha_selected_server', _dashState.server);
    } catch (e) {
        console.warn('Failed to load servers:', e);
        sel.innerHTML = '<option value="LAB2">LAB2</option><option value="LAB1">LAB1</option>';
        _dashState.server = _dashState.server || 'LAB2';
    }
}

function onServerChange() {
    const sel = document.getElementById('server-select');
    if (!sel) return;
    _dashState.server = sel.value;
    localStorage.setItem('vha_selected_server', _dashState.server);
    _trendState.visible = null;
    _trendState.pickerOpen = false;
    loadSelectedViews();
}

/* ---- Classify -------------------------------------------- */
function classify(pct) {
    if (pct === null || pct === undefined || Number.isNaN(pct)) return 'unreachable';
    if (pct >= 90) return 'critical';
    if (pct >= 60) return 'moderate';
    return 'healthy';
}
function fillClass(s)  { return 'fill-' + s; }
function accentClass(s){ return 'tile-accent-' + s; }
function pctClass(s)   { return 'pct-' + s; }
function pillClass(s)  { return 'pill-' + s; }
function statusPill(s) {
    const labels = {
        critical: 'Critical — Action Required',
        moderate: 'Moderate Usage',
        healthy: 'Healthy',
        unreachable: 'Unreachable',
        unknown: 'Status Unknown',
    };
    return `<span class="status-pill ${pillClass(s)}">${labels[s] || s}</span>`;
}

/* ---- Refresh --------------------------------------------- */
async function refreshDashboard() {
    const btn  = document.getElementById('refresh-btn');
    const icon = document.getElementById('refresh-icon');
    if (!btn) return;

    btn.disabled = true;
    btn.classList.add('refreshing');
    icon.textContent = '⟳';

    // Clear dynamic content and re-render
    const content = document.getElementById('dynamic-content');
    if (content) {
        const html = await fetch('/home').then(r => r.text());
        content.innerHTML = html;
    }

    await initDashboard();

    btn.disabled = false;
    btn.classList.remove('refreshing');
    icon.textContent = '↻';
}

/* ---- Overall health (rule-based, no LLM) ----------------- */
function overallHealthFromCounts(d) {
    const high = d.high || 0;
    const moderate = d.moderate || 0;
    const unreachable = d.unreachable || 0;
    const healthy = d.healthy || 0;
    if (high > 0) return { key: 'critical', label: 'Critical' };
    if (moderate > 0) return { key: 'warning', label: 'Warning' };
    if (unreachable > 0) return { key: 'watch', label: 'Watch' };
    if (healthy > 0) return { key: 'healthy', label: 'Healthy' };
    return { key: 'unknown', label: 'No data' };
}

function _applyOverallHealthBadge(health) {
    const badge = document.getElementById('agent-overall-badge');
    const card  = document.getElementById('agent-summary-card');
    if (badge) {
        const pill = health.key === 'warning' || health.key === 'watch' ? 'moderate'
                   : health.key === 'unknown' ? 'unknown'
                   : health.key;
        badge.className = 'status-pill ' + pillClass(pill);
        badge.textContent = health.label;
    }
    if (card) {
        const color = health.key === 'critical' ? 'var(--red)'
                    : (health.key === 'warning' || health.key === 'watch') ? 'var(--amber)'
                    : health.key === 'healthy' ? 'var(--green)'
                    : 'var(--purple)';
        card.style.borderTopColor = color;
    }
}

/* ---- Agent Summary --------------------------------------- */
function toggleAgentSummary() {
    const panel = document.getElementById('agent-summary-panel');
    const btn   = document.getElementById('btn-toggle-agent-summary');
    if (!panel) return;

    _agentState.open = !_agentState.open;
    panel.classList.toggle('hidden', !_agentState.open);
    if (btn) {
        btn.setAttribute('aria-expanded', String(_agentState.open));
        btn.classList.toggle('open', _agentState.open);
        const label = _agentState.open ? 'Hide' : 'Details';
        btn.innerHTML = `${label} <span class="chevron" aria-hidden="true">&#9662;</span>`;
    }

    if (_agentState.open && !_agentState.fetched) {
        _agentState.fetched = true;
        loadAgentSummary();
    }
}

function toggleAgentSection(btn) {
    const section = btn && btn.closest ? btn.closest('.agent-section') : null;
    if (!section || section.classList.contains('is-empty')) return;
    const open = !section.classList.contains('open');
    section.classList.toggle('open', open);
    const body = section.querySelector('.agent-section-body');
    if (body) body.classList.toggle('hidden', !open);
    btn.setAttribute('aria-expanded', String(open));
}

async function loadAgentSummary() {
    const content = document.getElementById('agent-summary-content');
    const empty   = document.getElementById('agent-summary-empty');
    const tsEl    = document.getElementById('agent-summary-generated');

    let d;
    try {
        d = await fetch('/get_agent_summary').then(r => r.json());
    } catch (e) {
        if (content) content.classList.add('hidden');
        if (empty) {
            empty.classList.remove('hidden');
            const text = empty.querySelector('.agent-empty-text');
            if (text) text.textContent = 'No data available';
        }
        return;
    }

    if (!d.exists || !d.data.trim()) {
        if (content) {
            content.innerHTML = '';
            content.classList.add('hidden');
        }
        if (empty) empty.classList.remove('hidden');
        return;
    }

    if (empty) empty.classList.add('hidden');

    const raw   = d.data;
    const lines = raw.split('\n');

    // Extract "Generated:" timestamp from first line written by agent_runner
    let bodyLines = lines;
    if (lines[0] && lines[0].startsWith('Generated:')) {
        if (tsEl) tsEl.textContent = lines[0];
        bodyLines = lines.slice(2);   // skip "Generated:" line and blank line
    }

    const body = bodyLines.join('\n').trim();

    const SECTIONS = [
        'OVERALL HEALTH RATING',
        'EXECUTIVE SUMMARY',
        'ACTIVE TC VOLUME',
        'ALL DRIVES',
        'ANOMALIES DETECTED',
        'ACTIONS TAKEN',
        'RECOMMENDATIONS',
    ];

    const SECTION_META = {
        'OVERALL HEALTH RATING': { icon: '🩺', badge: 'sb-purple' },
        'EXECUTIVE SUMMARY':     { icon: '📌', badge: 'sb-purple' },
        'ACTIVE TC VOLUME':      { icon: '💾', badge: 'sb-blue' },
        'ALL DRIVES':            { icon: '🖥',  badge: 'sb-purple' },
        'ANOMALIES DETECTED':    { icon: '⚠️', badge: 'sb-amber' },
        'ACTIONS TAKEN':         { icon: '⚡', badge: 'sb-cyan' },
        'RECOMMENDATIONS':       { icon: '📋', badge: 'sb-green' },
    };

    const sectionMap = {};
    let currentSection = null;
    let currentLines   = [];

    body.split('\n').forEach(line => {
        const matchedSection = SECTIONS.find(s =>
            line.trim().toUpperCase().startsWith(s)
        );
        if (matchedSection) {
            if (currentSection) sectionMap[currentSection] = currentLines.join('\n').trim();
            currentSection = matchedSection;
            const colonIdx = line.indexOf(':');
            currentLines   = colonIdx >= 0 ? [line.slice(colonIdx + 1).trim()] : [];
        } else if (currentSection) {
            currentLines.push(line);
        }
    });
    if (currentSection) sectionMap[currentSection] = currentLines.join('\n').trim();

    const renderSections = [
        'OVERALL HEALTH RATING',
        'EXECUTIVE SUMMARY',
        'ACTIVE TC VOLUME',
        'ALL DRIVES',
        'ANOMALIES DETECTED',
        'ACTIONS TAKEN',
        'RECOMMENDATIONS',
    ];

    let html = '';
    renderSections.forEach(sec => {
        const text = (sectionMap[sec] || '').trim();
        const hasData = !!text;
        const meta = SECTION_META[sec] || { icon: '•', badge: null };
        const badgeHtml = meta.badge
            ? `<span class="sect-badge ${meta.badge}" style="margin-left:auto;font-size:0.62rem">${sec}</span>`
            : '';
        if (!hasData) {
            html += `
            <div class="agent-section is-empty">
                <div class="agent-section-head">
                    <span class="agent-section-icon">${meta.icon}</span>
                    <span class="agent-section-title">${sec}</span>
                    ${badgeHtml}
                </div>
                <div class="agent-section-body">
                    <div class="empty-hint">No data available</div>
                </div>
            </div>`;
            return;
        }
        const formattedText = _formatSummaryText(text, sec);
        html += `
        <div class="agent-section">
            <button type="button" class="agent-section-head" onclick="toggleAgentSection(this)" aria-expanded="false">
                <span class="agent-section-icon">${meta.icon}</span>
                <span class="agent-section-title">${sec}</span>
                ${badgeHtml}
                <span class="chevron" aria-hidden="true">&#9662;</span>
            </button>
            <div class="agent-section-body hidden">${formattedText}</div>
        </div>`;
    });

    if (!Object.keys(sectionMap).length) {
        html = `<pre class="agent-raw-text">${_esc(body)}</pre>`;
    }

    if (content) {
        content.innerHTML = html;
        content.classList.remove('hidden');
    }
}

function _esc(str) {
    return str.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

function _formatSummaryText(text, section) {
    const lines = text.split('\n');
    let html = '';
    lines.forEach(line => {
        const trimmed = line.trim();
        if (!trimmed) return;

        // Bullet / list item lines (start with -, •, *, number.)
        if (/^[-•*]\s/.test(trimmed) || /^\d+\.\s/.test(trimmed)) {
            const content = _esc(trimmed.replace(/^[-•*\d.]\s*/, ''));
            html += `<div class="agent-list-item">${content}</div>`;
            return;
        }

        // Key: Value lines
        if (/^[A-Za-z ]+\s*:/.test(trimmed)) {
            const colonIdx = trimmed.indexOf(':');
            const key      = _esc(trimmed.slice(0, colonIdx).trim());
            const val      = _esc(trimmed.slice(colonIdx + 1).trim());
            if (val) {
                const valClass = _summaryValueClass(val);
                html += `<div class="agent-kv-row">
                    <span class="agent-kv-key">${key}</span>
                    <span class="agent-kv-val ${valClass}">${val}</span>
                </div>`;
                return;
            }
        }

        html += `<div class="agent-text-line">${_esc(trimmed)}</div>`;
    });
    return html || `<div class="agent-text-line">${_esc(text)}</div>`;
}

function _summaryValueClass(val) {
    const v = val.toUpperCase();
    if (v.includes('CRITICAL'))  return 'aval-critical';
    if (v.includes('WARNING') || v.includes('WATCH')) return 'aval-warning';
    if (v.includes('HEALTHY'))   return 'aval-healthy';
    if (v.includes('PERFORMED') || v.includes('SWITCHED')) return 'aval-warning';
    if (v.includes('NO SWITCH') || v.includes('NOT REQUIRED') || v.includes('NO ACTION')) return 'aval-ok';
    if (v.includes('NONE') || v.includes('NO ANOMAL')) return 'aval-ok';
    return '';
}

async function generateAgentSummary() {
    const btn  = document.getElementById('btn-generate-summary');
    const icon = document.getElementById('generate-summary-icon');
    if (!btn) return;

    btn.disabled = true;
    btn.classList.add('generating');
    if (icon) icon.textContent = '⟳';

    const content = document.getElementById('agent-summary-content');
    const empty   = document.getElementById('agent-summary-empty');
    if (content) content.innerHTML = '<div class="agent-generating-msg">&#129302;&nbsp; Claude is analysing your volumes&hellip;</div>';
    if (content) content.classList.remove('hidden');
    if (empty)   empty.classList.add('hidden');

    try {
        const resp = await fetch('/run_agent_summary', { method: 'POST' });
        const d    = await resp.json();
        if (d.ok) {
            _agentState.fetched = true;
            await loadAgentSummary();
        } else {
            if (content) content.innerHTML =
                `<div class="agent-error-msg">&#10060;&nbsp; Agent error: ${_esc(d.error || 'Unknown error')}</div>`;
        }
    } catch (err) {
        if (content) content.innerHTML =
            `<div class="agent-error-msg">&#10060;&nbsp; Request failed: ${_esc(String(err))}</div>`;
    } finally {
        btn.disabled = false;
        btn.classList.remove('generating');
        if (icon) icon.textContent = '⚡';
    }
}

/* ---- Last Update ----------------------------------------- */
async function loadLastUpdate() {
    const d = await fetch('/get_last_update').then(r => r.json());
    const el = document.getElementById('last-update-header');
    if (el) el.innerHTML = 'Last updated: <span>' + d.last_update + '</span>';
}

/* ---- Alert Banner ---------------------------------------- */
async function loadAlertBanner() {
    const banner = document.getElementById('alert-banner');
    if (!banner) return;
    banner.classList.add('hidden');
    banner.className = 'alert-banner hidden';
    const d = await fetch(withServer('/get_alert_message')).then(r => r.json());
    if (!d.message) return;
    const icon = d.type === 'switch' ? '&#128260;' : '&#9888;&#65039;';
    banner.innerHTML = icon + '&nbsp; ' + d.message;
    banner.classList.remove('hidden');
    banner.classList.add(d.type === 'switch' ? 'switch-alert' : 'critical');
}

/* ---- KPI Strip + Donut ----------------------------------- */
async function loadKpiStrip() {
    const d     = await fetch(withServer('/get_drive_category_counts')).then(r => r.json());
    const total = d.high + d.moderate + d.healthy + (d.unreachable || 0);

    _setText('kpi-total',       total);
    _setText('kpi-critical',    d.high);
    _setText('kpi-moderate',    d.moderate);
    _setText('kpi-healthy',     d.healthy);
    _setText('kpi-unreachable', d.unreachable || 0);

    _applyOverallHealthBadge(overallHealthFromCounts(d));
    _drawUtilSplit(d.high, d.moderate, d.healthy, total, d.unreachable || 0);
}

function _drawUtilSplit(high, moderate, healthy, total, unreachable) {
    const reachableTotal = high + moderate + healthy;
    const pctOf = n => reachableTotal > 0 ? ((n / reachableTotal) * 100).toFixed(1) : 0;

    const segs = [
        { id: 'useg-critical', val: high,     pct: pctOf(high) },
        { id: 'useg-moderate', val: moderate, pct: pctOf(moderate) },
        { id: 'useg-healthy',  val: healthy,  pct: pctOf(healthy) },
    ];

    segs.forEach(s => {
        const el = document.getElementById(s.id);
        if (!el) return;
        el.style.width = (reachableTotal > 0 ? s.pct : 0) + '%';
        el.title = `${s.val} volumes (${s.pct}%)`;
    });

    const ticks = document.getElementById('util-bar-ticks');
    if (ticks) {
        ticks.innerHTML = segs
            .filter(s => s.val > 0)
            .map(s => `<span style="width:${s.pct}%">${s.pct}%</span>`)
            .join('');
    }

    [
        { numId: 'um-critical', pctId: 'ump-critical', val: high,     pct: pctOf(high) },
        { numId: 'um-moderate', pctId: 'ump-moderate', val: moderate, pct: pctOf(moderate) },
        { numId: 'um-healthy',  pctId: 'ump-healthy',  val: healthy,  pct: pctOf(healthy) },
    ].forEach(m => {
        _setText(m.numId, m.val);
        _setText(m.pctId, m.pct + '%');
    });

    _setText('util-total', total);
    _setText('util-unreachable', unreachable);
}

/* ---- Active TC Volume ------------------------------------ */
async function loadCurrentVolume() {
    const d    = await fetch(withServer('/get_current_volume')).then(r => r.json());
    const card = document.getElementById('tc-volume-card');
    const badge = document.getElementById('tc-vol-server-badge');
    if (badge) badge.textContent = d.server || selectedServer() || 'Teamcenter';

    _setText('tc-vol-name', d.name || 'UNKNOWN');
    const pathEl = document.getElementById('tc-vol-path');
    if (pathEl) pathEl.textContent = d.mountpoint || '';

    const stats = document.getElementById('tc-vol-stats');
    const barWrap = document.getElementById('tc-vol-bar-wrap');
    const actions = document.getElementById('tc-switch-actions');
    if (stats) stats.style.display = 'none';
    if (barWrap) barWrap.style.display = 'none';
    if (actions) actions.style.display = 'none';

    _trendState.currentVolume = d.name || '';
    _trendState.currentServer = d.server || selectedServer();

    if (d.found && d.percent !== null && d.percent !== undefined) {
        const s = d.status || classify(d.percent);
        _setText('tc-vol-used',  d.used_gb);
        _setText('tc-vol-total', d.total_gb);
        _setText('tc-vol-free',  d.free_gb);
        _setText('tc-vol-pct',   d.percent + '%');
        _show('tc-vol-stats');
        _show('tc-vol-bar-wrap');

        const bar = document.getElementById('tc-vol-bar');
        if (bar) {
            bar.style.width = d.percent + '%';
            bar.className = 'progress-fill ' + fillClass(s);
        }

        const badgeEl = document.getElementById('tc-vol-badge');
        if (badgeEl) badgeEl.innerHTML = statusPill(s);
        if (card) card.style.borderTopColor = _statusColor(s);

        await _populateSwitchTargets(d.name);
    } else {
        const badgeEl = document.getElementById('tc-vol-badge');
        if (badgeEl) {
            badgeEl.innerHTML = statusPill('unreachable');
        }
        if (card) card.style.borderTopColor = 'var(--text-muted)';
    }
}

async function _populateSwitchTargets(currentName) {
    const actions = document.getElementById('tc-switch-actions');
    const select  = document.getElementById('tc-switch-target');
    if (!actions || !select) return;

    const all = await fetch('/get_all_drives').then(r => r.json());
    const targets = (all.drives || []).filter(d =>
        d.reachable &&
        d.percent !== null &&
        d.name !== currentName
    );

    if (!targets.length) {
        actions.style.display = 'none';
        return;
    }

    select.innerHTML = targets.map(d =>
        `<option value="${_esc(d.name)}" data-server="${_esc(d.server)}">` +
        `${_esc(d.server)} / ${_esc(d.name)} (${d.percent}%)</option>`
    ).join('');
    actions.style.display = '';
}

async function runVolumeSwitch() {
    const select = document.getElementById('tc-switch-target');
    const btn    = document.getElementById('btn-switch-volume');
    const curEl  = document.getElementById('tc-vol-name');
    if (!select || !curEl) return;

    const current = curEl.textContent.trim();
    const next    = select.value;
    if (!current || !next || current === 'UNKNOWN' || current === '—') {
        alert('Cannot switch: active volume is unknown.');
        return;
    }
    if (!confirm(`Switch Teamcenter default volume from "${current}" to "${next}"?`)) return;

    if (btn) {
        btn.disabled = true;
        btn.textContent = 'Switching…';
    }
    try {
        const resp = await fetch('/switch_volume', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ current, next, server: selectedServer() }),
        });
        const d = await resp.json();
        if (d.ok) {
            await loadSwitchLog();
            await loadSwitchHistory();
            alert('Volume switch completed. See Switch Log for details.');
        } else {
            alert('Volume switch failed: ' + (d.error || 'see Switch Log'));
            await loadSwitchLog();
        }
    } catch (err) {
        alert('Switch request failed: ' + err);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.textContent = 'Switch Volume';
        }
    }
}

/* ---- Most-Used Drive ------------------------------------- */
async function loadTopDrive() {
    const d = await fetch('/get_critical_drive').then(r => r.json());
    if (!d.drive) return;
    const drive = d.drive;
    const s     = classify(drive.percent);

    _setText('top-drive-name',  drive.name + '  (' + drive.mountpoint + ')');
    _setText('top-drive-used',  drive.used_gb);
    _setText('top-drive-total', drive.total_gb);
    _setText('top-drive-free',  drive.free_gb);
    _setText('top-drive-pct',   drive.percent + '%');

    const bar = document.getElementById('top-drive-bar');
    bar.style.width  = drive.percent + '%';
    bar.className    = 'progress-fill ' + fillClass(s);

    document.getElementById('top-drive-badge').innerHTML = statusPill(s);

    const card = document.getElementById('top-drive-card');
    if (card) card.style.borderTopColor = _statusColor(s);
}

/* ---- Available Drives (kept for later reuse) ------------- */
async function loadAvailableDrives() {
    const d    = await fetch(withServer('/get_available_drives')).then(r => r.json());
    const list = document.getElementById('available-drives-list');
    if (!list) return;
    list.innerHTML = '';

    if (d.drives && d.drives.length > 0) {
        d.drives.forEach(drive => {
            list.innerHTML += `
                <div class="drive-row">
                    <span>
                        <span class="drive-row-name">${drive.server || ''} / ${drive.name}</span>
                        <span class="drive-row-mount">${drive.mountpoint || ''}</span>
                    </span>
                    <span class="dr-pct-chip">${drive.percent}%</span>
                </div>`;
        });
    } else {
        list.innerHTML = `<div class="no-data">No available volumes below 60% for ${selectedServer() || 'selection'}</div>`;
    }

    const footer  = document.getElementById('available-drives-status');
    if (footer) {
        const isWarn = d.status.includes('Action') || d.status.includes('not available');
        footer.textContent = (isWarn ? '⚠  ' : '✓  ') + d.status;
        footer.className   = 'status-footer ' + (isWarn ? 'warn' : 'ok');
    }
}

/* ---- All Volumes Overview (all servers, all states) ------ */
const VOLUME_STATUS_RANK = { critical: 0, moderate: 1, unreachable: 2, unknown: 3, healthy: 4 };

async function loadAllDrives() {
    const d    = await fetch('/get_all_drives').then(r => r.json());
    const body = document.getElementById('all-drives-body');
    if (!body) return;
    body.innerHTML = '';
    _volumeOverviewState.expanded = false;

    const drives = d.drives || [];
    if (!drives.length) {
        body.innerHTML = '<div class="empty-hint">No data available</div>';
        const moreBtn = document.getElementById('btn-show-more-volumes');
        const moreWrap = document.getElementById('all-drives-more-wrap');
        if (moreBtn) moreBtn.classList.add('hidden');
        if (moreWrap) moreWrap.classList.add('hidden');
        return;
    }

    drives.sort((a, b) => {
        const sa = a.status || classify(a.percent);
        const sb = b.status || classify(b.percent);
        const ra = VOLUME_STATUS_RANK[sa] ?? 9;
        const rb = VOLUME_STATUS_RANK[sb] ?? 9;
        if (ra !== rb) return ra - rb;
        const pa = a.percent == null ? -1 : a.percent;
        const pb = b.percent == null ? -1 : b.percent;
        return pb - pa;
    });

    const grid = document.createElement('div');
    grid.className = 'all-drives-grid';
    grid.id = 'all-drives-grid';

    drives.forEach((drive, idx) => {
        const s       = drive.status || classify(drive.percent);
        const tcBadge = drive.is_current_tc_vol ? `<span class="tc-badge">TC Active</span>` : '';
        const srvBadge = `<span class="server-badge">${drive.server || '?'}</span>`;
        const pctText = drive.reachable && drive.percent !== null && drive.percent !== undefined
            ? `${drive.percent}%`
            : 'N/A';
        const barWidth = drive.reachable && drive.percent != null ? drive.percent : 0;
        const meta = drive.reachable
            ? `<span>Used&nbsp;${drive.used_gb}</span>
               <span>Free&nbsp;${drive.free_gb}</span>
               <span>Total&nbsp;${drive.total_gb}</span>`
            : `<span class="unreachable-note">Path configured but unreachable</span>`;
        const extraClass = idx >= 5 ? ' drive-tile-extra hidden' : '';

        grid.innerHTML += `
            <div class="drive-tile ${accentClass(s)}${extraClass}">
                <div class="drive-tile-top">
                    <div>
                        <div class="drive-tile-name">${srvBadge} ${drive.name} ${tcBadge}</div>
                        <div class="drive-tile-mount">${drive.mountpoint || ''} ${drive.fstype ? '&middot; ' + drive.fstype : ''}</div>
                    </div>
                    <div class="drive-tile-pct ${pctClass(s)}">${pctText}</div>
                </div>
                <div class="progress-track">
                    <div class="progress-fill ${fillClass(s)}" style="width:${barWidth}%"></div>
                </div>
                <div class="drive-tile-meta">${meta}</div>
            </div>`;
    });

    body.appendChild(grid);

    _volumeOverviewState.extraCount = Math.max(0, drives.length - 5);
    const moreBtn = document.getElementById('btn-show-more-volumes');
    const moreWrap = document.getElementById('all-drives-more-wrap');
    if (moreBtn) {
        if (_volumeOverviewState.extraCount > 0) {
            moreBtn.classList.remove('hidden');
            moreBtn.textContent = 'Show more (' + _volumeOverviewState.extraCount + ')';
            if (moreWrap) moreWrap.classList.remove('hidden');
        } else {
            moreBtn.classList.add('hidden');
            if (moreWrap) moreWrap.classList.add('hidden');
        }
    }
}

function toggleAllVolumesExpand() {
    _volumeOverviewState.expanded = !_volumeOverviewState.expanded;
    document.querySelectorAll('#all-drives-grid .drive-tile-extra').forEach(el => {
        el.classList.toggle('hidden', !_volumeOverviewState.expanded);
    });
    const moreBtn = document.getElementById('btn-show-more-volumes');
    if (!moreBtn) return;
    moreBtn.textContent = _volumeOverviewState.expanded
        ? 'Show less'
        : 'Show more (' + _volumeOverviewState.extraCount + ')';
}

/* ---- Detail cards (text logs): empty vs expandable ------- */
function toggleDetailCard(key) {
    const detail = document.getElementById(key + '-detail');
    const body   = document.getElementById(key + '-body');
    const btn    = document.getElementById('btn-toggle-' + key);
    if (!detail || detail.dataset.hasData !== '1') return;

    _detailCardState[key] = !_detailCardState[key];
    const open = _detailCardState[key];
    detail.classList.toggle('hidden', !open);
    if (body) body.classList.toggle('hidden', !open);
    if (btn) {
        btn.setAttribute('aria-expanded', String(open));
        btn.classList.toggle('open', open);
        const label = open ? 'Hide' : 'Details';
        btn.innerHTML = `${label} <span class="chevron" aria-hidden="true">&#9662;</span>`;
    }
}

function _setDetailCard(key, hasData, text) {
    const empty  = document.getElementById(key + '-empty');
    const detail = document.getElementById(key + '-detail');
    const body   = document.getElementById(key + '-body');
    const pre    = document.getElementById(key + '-content');
    const btn    = document.getElementById('btn-toggle-' + key);

    _detailCardState[key] = false;

    if (!hasData) {
        if (body) body.classList.remove('hidden');
        if (empty) empty.classList.remove('hidden');
        if (detail) {
            detail.classList.add('hidden');
            detail.dataset.hasData = '0';
        }
        if (pre) pre.textContent = '';
        if (btn) {
            btn.classList.add('hidden');
            btn.setAttribute('aria-expanded', 'false');
            btn.classList.remove('open');
        }
        return;
    }

    if (empty) empty.classList.add('hidden');
    if (body) body.classList.add('hidden');
    if (pre) {
        pre.textContent = text;
        pre.style.color = '';
    }
    if (detail) {
        detail.classList.add('hidden');
        detail.dataset.hasData = '1';
    }
    if (btn) {
        btn.classList.remove('hidden');
        btn.setAttribute('aria-expanded', 'false');
        btn.classList.remove('open');
        btn.innerHTML = 'Details <span class="chevron" aria-hidden="true">&#9662;</span>';
    }
}

/* ---- Switch Log ------------------------------------------ */
async function loadSwitchLog() {
    const d    = await fetch('/get_switch_log').then(r => r.json());
    const card = document.getElementById('switch-log-card');
    const hasData = !!(d.exists && d.data && d.data.trim());
    _setDetailCard('switch-log', hasData, hasData ? d.data : '');
    if (card && hasData && (d.data.includes('SUCCESS') || d.data.includes('PARTIAL'))) {
        card.style.borderTopColor = 'var(--amber)';
    }
}

/* ---- Switch History -------------------------------------- */
async function loadSwitchHistory() {
    const d = await fetch('/get_switch_history').then(r => r.json());
    const hasData = !!(d.exists && d.data && d.data.trim());
    _setDetailCard('switch-history', hasData, hasData ? d.data : '');
}

function openHistoryModal() {
    const modal = document.getElementById('switchHistoryModal');
    if (!modal) return;
    const src  = document.getElementById('switch-history-content');
    const dest = document.getElementById('switch-history-modal-content');
    if (src && dest) dest.textContent = src.textContent;
    modal.classList.remove('hidden');
}

/* ---- Modal helpers --------------------------------------- */
function openModal(id) {
    const modal = document.getElementById(id);
    if (!modal) return;
    const src  = document.getElementById('switch-log-content');
    const dest = document.getElementById('switch-modal-content');
    if (src && dest) dest.textContent = src.textContent;
    modal.classList.remove('hidden');
}
function closeModal(id, event) {
    const modal = document.getElementById(id);
    if (!modal) return;
    if (!event || event.target === modal) modal.classList.add('hidden');
}

/* ---- Usage Trend Chart ----------------------------------- */
const _trendState = {
    range: 'week',
    visible: null,
    pickerOpen: false,
    currentVolume: '',
    currentServer: '',
};
let   _trendRawData = null;

async function loadUsageTrend() {
    const d = await fetch(withServer('/get_usage_history')).then(r => r.json());
    _trendRawData = (d.data || '').trim();
    _renderTrend();
}

function _parseTrendTs(ts) {
    const m = String(ts).match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/);
    if (!m) return null;
    const months = { Jan:0,Feb:1,Mar:2,Apr:3,May:4,Jun:5,Jul:6,Aug:7,Sep:8,Oct:9,Nov:10,Dec:11 };
    const month = months[m[2]];
    if (month === undefined) return null;
    return new Date(Number(m[3]), month, Number(m[1]), Number(m[4] || 0), Number(m[5] || 0)).getTime();
}

function _defaultVisibleDrive(allDrives) {
    const server = _trendState.currentServer || selectedServer();
    const volName = (_trendState.currentVolume || '').trim();
    if (volName && volName !== 'UNKNOWN' && volName !== '—') {
        const full = server ? (server + '/' + volName) : '';
        if (full && allDrives.includes(full)) return full;
        if (allDrives.includes(volName)) return volName;
        const hit = allDrives.find(d => d === volName || d.endsWith('/' + volName));
        if (hit) return hit;
    }
    if (server) {
        const prefixed = allDrives.find(d => d.startsWith(server + '/'));
        if (prefixed) return prefixed;
    }
    return allDrives[0] || null;
}

function _renderTrend() {
    const svg             = document.getElementById('usageTrendChart');
    const legendContainer = document.getElementById('usageLegend');
    const filterBar       = document.getElementById('trend-filters');
    const pickerWrap      = document.getElementById('trend-volume-picker');
    const statsWrap       = document.getElementById('trendStatsTable');
    if (!svg) return;
    svg.innerHTML = '';
    if (legendContainer) legendContainer.innerHTML = '';

    if (!_trendRawData) {
        _svgMsg(svg, 'No data available');
        if (filterBar) filterBar.innerHTML = '';
        if (pickerWrap) pickerWrap.innerHTML = '';
        if (statsWrap) statsWrap.innerHTML = '';
        return;
    }

    const allRecords = [];
    _trendRawData.split('\n').filter(Boolean).forEach(line => {
        const parts = line.split('|').map(x => x.trim());
        if (parts.length < 3) return;
        const [ts, drive, pctStr] = parts;
        const pct = parseFloat(pctStr.replace('%', ''));
        if (!isNaN(pct)) allRecords.push({ ts, drive, pct, t: _parseTrendTs(ts) });
    });

    if (!allRecords.length) {
        _svgMsg(svg, 'No data available');
        if (filterBar) filterBar.innerHTML = '';
        if (pickerWrap) pickerWrap.innerHTML = '';
        return;
    }

    const allDrives = [...new Set(allRecords.map(r => r.drive))];
    const parsedTimes = allRecords.map(r => r.t).filter(t => t != null);
    const latestT = parsedTimes.length ? Math.max.apply(null, parsedTimes) : null;

    if (!(_trendState.visible instanceof Set) || ![..._trendState.visible].some(d => allDrives.includes(d))) {
        const def = _defaultVisibleDrive(allDrives);
        _trendState.visible = new Set(def ? [def] : []);
    }

    const MS_DAY = 24 * 60 * 60 * 1000;
    const rangeMs = { day: MS_DAY, week: 7 * MS_DAY, month: 30 * MS_DAY };
    let records = allRecords;
    if (_trendState.range !== 'all' && latestT != null && rangeMs[_trendState.range]) {
        const cutoff = latestT - rangeMs[_trendState.range];
        records = allRecords.filter(r => r.t == null || r.t >= cutoff);
    }

    const labels = [...new Set(records.map(r => r.ts))];
    const palette  = ['#7c5cfc','#22c55e','#f59e0b','#3b82f6','#ef4444','#06b6d4','#ec4899','#a78bfa'];
    const colorMap = {};
    allDrives.forEach((drive, i) => { colorMap[drive] = palette[i % palette.length]; });

    if (filterBar) {
        const ranges = [
            { key: 'day',   label: 'Day' },
            { key: 'week',  label: 'Week' },
            { key: 'month', label: 'Month' },
            { key: 'all',   label: 'All' },
        ];
        const rangeHtml = ranges.map(r =>
            `<button type="button" class="trend-range-btn ${_trendState.range === r.key ? 'active' : ''}"
                     onclick="_setTrendRange('${r.key}')">${r.label}</button>`
        ).join('');
        filterBar.innerHTML = `
            <div class="trend-filter-row">
                <div class="trend-filter-group">
                    <span class="trend-filter-label">Time Range</span>
                    <div class="trend-range-btns">${rangeHtml}</div>
                </div>
            </div>`;
    }

    if (pickerWrap) {
        const nSel = [..._trendState.visible].filter(d => allDrives.includes(d)).length;
        const menu = allDrives.map(drive => {
            const on = _trendState.visible.has(drive);
            const dot = `<span class="trend-picker-dot" style="background:${colorMap[drive]}"></span>`;
            return `<label class="trend-picker-item ${on ? '' : 'dimmed'}">
                        <input type="checkbox" ${on ? 'checked' : ''} onchange="_toggleDrive('${_esc(drive)}')">
                        ${dot}<span>${_esc(drive)}</span>
                    </label>`;
        }).join('');
        pickerWrap.innerHTML = `
            <button type="button" class="trend-picker-btn ${_trendState.pickerOpen ? 'open' : ''}"
                    onclick="_toggleTrendPicker(event)" title="Select volumes to plot">
                Volumes (${nSel}) <span class="chevron">&#9662;</span>
            </button>
            <div class="trend-picker-menu ${_trendState.pickerOpen ? '' : 'hidden'}">${menu || '<div class="empty-hint">No volumes</div>'}</div>`;
    }

    const visibleDrives = allDrives.filter(d => _trendState.visible.has(d));
    const byDrive = {};
    visibleDrives.forEach(drive => {
        byDrive[drive] = records.filter(r => r.drive === drive);
    });

    if (!visibleDrives.length) {
        _svgMsg(svg, 'Select a volume in the chart corner to plot usage.');
        if (statsWrap) statsWrap.innerHTML = '';
        return;
    }

    if (labels.length < 2) {
        _svgMsg(svg, 'Not enough history points yet — run analysis again to build trend.');
        _renderStatsTable(statsWrap, visibleDrives, records, colorMap);
        return;
    }

    const W      = svg.clientWidth  || 700;
    const H      = svg.clientHeight || 280;
    const pad    = { top: 20, right: 90, bottom: 42, left: 46 };
    const innerW = W - pad.left - pad.right;
    const innerH = H - pad.top  - pad.bottom;
    const xStep  = innerW / Math.max(labels.length - 1, 1);

    const defs = _el('defs');
    visibleDrives.forEach((drive, i) => {
        const grad = _el('linearGradient');
        grad.setAttribute('id', 'grad_' + i);
        grad.setAttribute('x1', '0'); grad.setAttribute('y1', '0');
        grad.setAttribute('x2', '0'); grad.setAttribute('y2', '1');
        const s1 = _el('stop'); s1.setAttribute('offset', '0%');
        s1.setAttribute('stop-color', colorMap[drive]); s1.setAttribute('stop-opacity', '0.18');
        const s2 = _el('stop'); s2.setAttribute('offset', '100%');
        s2.setAttribute('stop-color', colorMap[drive]); s2.setAttribute('stop-opacity', '0');
        grad.appendChild(s1); grad.appendChild(s2);
        defs.appendChild(grad);
    });
    svg.appendChild(defs);

    for (let i = 0; i <= 100; i += 20) {
        const y  = pad.top + innerH - (i / 100) * innerH;
        const gl = _el('line');
        gl.setAttribute('x1', pad.left); gl.setAttribute('y1', y.toFixed(1));
        gl.setAttribute('x2', W - pad.right); gl.setAttribute('y2', y.toFixed(1));
        gl.setAttribute('stroke', '#e5e9f2'); gl.setAttribute('stroke-width', '1');
        svg.appendChild(gl);
        const yt = _el('text');
        yt.setAttribute('x', pad.left - 6); yt.setAttribute('y', (y + 4).toFixed(1));
        yt.setAttribute('text-anchor', 'end'); yt.setAttribute('font-size', '9'); yt.setAttribute('fill', '#8b93a7');
        yt.textContent = i + '%';
        svg.appendChild(yt);
    }

    [{ y: 90, color: '#dc2626', label: '90% Critical' },
     { y: 60, color: '#d97706', label: '60% Moderate' }].forEach(ref => {
        const yy = pad.top + innerH - (ref.y / 100) * innerH;
        const rl = _el('line');
        rl.setAttribute('x1', pad.left); rl.setAttribute('y1', yy.toFixed(1));
        rl.setAttribute('x2', W - pad.right); rl.setAttribute('y2', yy.toFixed(1));
        rl.setAttribute('stroke', ref.color); rl.setAttribute('stroke-width', '1');
        rl.setAttribute('stroke-dasharray', '5,4'); rl.setAttribute('opacity', '0.55');
        svg.appendChild(rl);
        const rt = _el('text');
        rt.setAttribute('x', W - pad.right + 4); rt.setAttribute('y', (yy + 4).toFixed(1));
        rt.setAttribute('font-size', '8'); rt.setAttribute('fill', ref.color);
        rt.textContent = ref.label;
        svg.appendChild(rt);
    });

    const tickEvery = Math.ceil(labels.length / 7);
    labels.forEach((lbl, i) => {
        if (i % tickEvery !== 0 && i !== labels.length - 1) return;
        const x  = pad.left + xStep * i;
        const xt = _el('text');
        xt.setAttribute('x', x.toFixed(1)); xt.setAttribute('y', H - pad.bottom + 16);
        xt.setAttribute('text-anchor', 'middle'); xt.setAttribute('font-size', '8'); xt.setAttribute('fill', '#8b93a7');
        xt.textContent = lbl;
        svg.appendChild(xt);
    });

    const xa = _el('line');
    xa.setAttribute('x1', pad.left); xa.setAttribute('y1', pad.top + innerH);
    xa.setAttribute('x2', W - pad.right); xa.setAttribute('y2', pad.top + innerH);
    xa.setAttribute('stroke', '#d8dee9'); svg.appendChild(xa);
    const ya = _el('line');
    ya.setAttribute('x1', pad.left); ya.setAttribute('y1', pad.top);
    ya.setAttribute('x2', pad.left); ya.setAttribute('y2', pad.top + innerH);
    ya.setAttribute('stroke', '#d8dee9'); svg.appendChild(ya);

    visibleDrives.forEach((drive, idx) => {
        const color  = colorMap[drive];
        const points = byDrive[drive];
        if (!points || !points.length) return;

        const coords = points.map(pt => ({
            x: pad.left + xStep * labels.indexOf(pt.ts),
            y: pad.top + innerH - (pt.pct / 100) * innerH,
            pct: pt.pct, ts: pt.ts
        }));

        if (coords.length >= 2) {
            let aD = `M${coords[0].x.toFixed(2)} ${(pad.top + innerH).toFixed(2)} `;
            coords.forEach(c => { aD += `L${c.x.toFixed(2)} ${c.y.toFixed(2)} `; });
            aD += `L${coords[coords.length-1].x.toFixed(2)} ${(pad.top + innerH).toFixed(2)} Z`;
            const area = _el('path'); area.setAttribute('d', aD); area.setAttribute('fill', `url(#grad_${idx})`);
            svg.appendChild(area);
        }

        let lD = '';
        coords.forEach((c, i) => { lD += (i === 0 ? `M${c.x.toFixed(2)} ${c.y.toFixed(2)}` : ` L${c.x.toFixed(2)} ${c.y.toFixed(2)}`); });
        const ln = _el('path'); ln.setAttribute('d', lD); ln.setAttribute('stroke', color);
        ln.setAttribute('stroke-width', '2'); ln.setAttribute('fill', 'none'); ln.setAttribute('stroke-linejoin', 'round');
        svg.appendChild(ln);

        coords.forEach(c => {
            const ci = _el('circle');
            ci.setAttribute('cx', c.x.toFixed(2)); ci.setAttribute('cy', c.y.toFixed(2));
            ci.setAttribute('r', '4'); ci.setAttribute('fill', color);
            ci.setAttribute('stroke', '#ffffff'); ci.setAttribute('stroke-width', '1.5');
            const tt = _el('title'); tt.textContent = `${c.ts}  |  ${drive}  |  ${c.pct}%`;
            ci.appendChild(tt); svg.appendChild(ci);
        });

        if (legendContainer) {
            legendContainer.innerHTML += `
                <div class="trend-legend-item">
                    <span class="trend-dot" style="background:${color};border-radius:50%"></span>
                    <span>${drive}</span>
                </div>`;
        }
    });

    _renderStatsTable(statsWrap, visibleDrives, records, colorMap);
}

function _renderStatsTable(wrap, drives, records, colorMap) {
    if (!wrap) return;
    if (!drives.length) {
        wrap.innerHTML = '';
        return;
    }
    const rows = drives.map(drive => {
        const pts = records.filter(r => r.drive === drive).map(r => r.pct);
        if (!pts.length) return null;
        const latest = pts[pts.length - 1];
        const min    = Math.min(...pts);
        const max    = Math.max(...pts);
        const avg    = (pts.reduce((a, b) => a + b, 0) / pts.length).toFixed(1);
        const status = latest >= 90 ? 'critical' : latest >= 60 ? 'moderate' : 'healthy';
        return { drive, latest, min, max, avg, status, color: colorMap[drive] };
    }).filter(Boolean);

    if (!rows.length) {
        wrap.innerHTML = '<div class="empty-hint">No data available</div>';
        return;
    }

    const trs = rows.map(r => `
        <tr>
            <td><span class="trend-stat-dot" style="background:${r.color}"></span>${r.drive}</td>
            <td class="ts-num pct-${r.status}">${r.latest}%</td>
            <td class="ts-num">${r.min}%</td>
            <td class="ts-num">${r.max}%</td>
            <td class="ts-num">${r.avg}%</td>
            <td><span class="status-pill pill-${r.status}" style="font-size:0.65rem;padding:2px 8px">${r.status.charAt(0).toUpperCase()+r.status.slice(1)}</span></td>
        </tr>`).join('');

    wrap.innerHTML = `
        <table class="trend-stats-table">
            <thead><tr>
                <th>Drive</th><th>Latest</th><th>Min</th><th>Max</th><th>Avg</th><th>Status</th>
            </tr></thead>
            <tbody>${trs}</tbody>
        </table>`;
}

function _setTrendRange(key) {
    _trendState.range = key;
    _renderTrend();
}

function _toggleDrive(drive) {
    if (!(_trendState.visible instanceof Set)) _trendState.visible = new Set();
    if (_trendState.visible.has(drive)) _trendState.visible.delete(drive);
    else _trendState.visible.add(drive);
    _renderTrend();
}

function _toggleTrendPicker(event) {
    if (event) event.stopPropagation();
    _trendState.pickerOpen = !_trendState.pickerOpen;
    const menu = document.querySelector('#trend-volume-picker .trend-picker-menu');
    const btn  = document.querySelector('#trend-volume-picker .trend-picker-btn');
    if (menu) menu.classList.toggle('hidden', !_trendState.pickerOpen);
    if (btn) btn.classList.toggle('open', _trendState.pickerOpen);
}

document.addEventListener('click', (e) => {
    const wrap = document.getElementById('trend-volume-picker');
    if (!wrap || !_trendState.pickerOpen) return;
    if (wrap.contains(e.target)) return;
    _trendState.pickerOpen = false;
    const menu = wrap.querySelector('.trend-picker-menu');
    const btn  = wrap.querySelector('.trend-picker-btn');
    if (menu) menu.classList.add('hidden');
    if (btn) btn.classList.remove('open');
});

/* ---- Tiny helpers ---------------------------------------- */
function _setText(id, val) {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
}
function _show(id) {
    const el = document.getElementById(id);
    if (el) el.style.display = '';
}
function _el(tag) { return document.createElementNS('http://www.w3.org/2000/svg', tag); }
function _svgMsg(svg, msg) {
    const t = _el('text');
    t.setAttribute('x', '50%'); t.setAttribute('y', '50%');
    t.setAttribute('text-anchor', 'middle'); t.setAttribute('font-size', '12');
    t.setAttribute('fill', '#8b93a7');
    t.textContent = msg;
    svg.appendChild(t);
}
function _statusColor(s) {
    return s === 'critical' ? 'var(--red)'
         : s === 'moderate' ? 'var(--amber)'
         : s === 'unreachable' ? 'var(--text-muted)'
         : 'var(--green)';
}
