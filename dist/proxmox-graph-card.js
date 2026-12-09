
/* Proxmox Graph Card - independent Lovelace card
 * Proxmox Custom VE + Home Assistant history
 * Version 0.2.0
 */

const VERSION = "0.2.0";
const PLATFORM = "proxmoxve_custom";
const LEGACY_PLATFORM = "proxmoxve";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, c => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;",
  '"': "&quot;", "'": "&#39;"
}[c]));

const nval = v => {
  const n = Number(v);
  return v === null || v === undefined || v === "" || !Number.isFinite(n) ? null : n;
};

const clamp = v => Math.max(0, Math.min(100, v));

function roleOf(ent) {
  const id = ent.entity_id;
  const domain = id.split(".")[0];
  const k = String(ent.translation_key || id.split(".")[1] || "").toLowerCase();
  const tk = String(ent.translation_key || "").toLowerCase();

  if (domain === "sensor" || domain === "binary_sensor") {
    if (/status/.test(k) && !/storage/.test(k)) return "status";
    if (/cpu_used|(^|_)cpu(_|\s|$)/.test(k) && !/cpus/.test(k)) return "cpu";
    if (/memory.*(perc|usage)|mem.*perc/.test(k)) return "mem_pct";
    if (/memory_total|mem_total/.test(k)) return "mem_total";
    if (/memory_used|mem_used|(^|_)memory(_|\s|$)/.test(k)) return "mem_used";
    if (/disk.*(perc|usage)/.test(k)) return "disk_pct";
    if (/disk_total/.test(k)) return "disk_total";
    if (/disk_used|(^|_)disk(_|\s|$)/.test(k)) return "disk_used";
    if (/uptime/.test(k)) return "uptime";
    if (/ip_address/.test(k)) return "ip";
  }

  return null;
}

function classify(hass, cfg) {
  if (!hass.entities || !hass.devices) return null;

  const entities = Object.values(hass.entities);
  const platform = entities.some(e => e.platform === PLATFORM)
    ? PLATFORM
    : LEGACY_PLATFORM;

  const byDevice = {};
  const ids = new Set();

  for (const e of entities) {
    if (
      e.platform !== platform ||
      !e.device_id ||
      e.disabled_by ||
      e.hidden
    ) continue;

    const role = roleOf(e);
    if (!role) continue;

    (byDevice[e.device_id] ||= {})[role] ||= e;

    if (["cpu", "mem_pct", "mem_used", "mem_total"].includes(role)) {
      ids.add(e.entity_id);
    }
  }

  const out = { nodes: [], qemu: [], lxc: [] };

  for (const [deviceId, roles] of Object.entries(byDevice)) {
    const dev = hass.devices[deviceId];
    if (!dev) continue;

    const raw = dev.name_by_user || dev.name || "";
    const model = String(dev.model || "").toLowerCase();
    const m = raw.match(/^\s*(qemu|vm|lxc|ct|node)\b[\s_:-]*(.*)$/i);

    const prefix = (m?.[1] || "").toLowerCase();

    const kind =
      prefix === "node" || /node/.test(model) ? "node" :
      prefix === "lxc" || prefix === "ct" || /lxc|container/.test(model) ? "lxc" :
      prefix === "qemu" || prefix === "vm" || /qemu|virtual/.test(model) ? "qemu" :
      null;

    if (!kind || (!roles.cpu && !roles.status && !roles.mem_pct && !roles.mem_used)) {
      continue;
    }

    let name = (m ? m[2] : raw).trim() || raw;
    let vmid = "";

    const match =
      name.match(/^(.*?)\s*\((\d+)\)\s*$/) ||
      name.match(/^(.*?)\s+(\d{3,})$/);

    if (match) {
      name = match[1].trim() || name;
      vmid = match[2];
    }

    if (
      cfg.node &&
      kind === "node" &&
      !raw.toLowerCase().includes(cfg.node.toLowerCase())
    ) continue;

    out[kind === "node" ? "nodes" : kind].push({
      deviceId,
      name,
      vmid,
      kind,
      roles
    });
  }

  const sort = (a, b) =>
    (Number(a.vmid) || 0) - (Number(b.vmid) || 0) ||
    a.name.localeCompare(b.name, undefined, { numeric: true });

  out.nodes.sort((a, b) => a.name.localeCompare(b.name));
  out.qemu.sort(sort);
  out.lxc.sort(sort);

  // Les capteurs de surcharge RAM doivent aussi déclencher le rendu.
  for (const item of out.qemu) {
    const override = cfg.memory_sensors?.[String(item.vmid)];
    if (!override) continue;

    for (const id of [override.percent, override.use, override.free]) {
      if (id) ids.add(id);
    }
  }

  return { ...out, ids };
}

function svgPaths(points) {
  const W = 120, H = 36, N = points.length;

  const xy = points.map((v, i) =>
    v === null ? null : [
      N < 2 ? 0 : i * W / (N - 1),
      H - (clamp(v) / 100) * (H - 2) - 1
    ]
  );

  let line = "", area = "", seg = [];

  const flush = () => {
    if (seg.length > 1) {
      const p = seg.map(([x, y]) =>
        `${x.toFixed(1)},${y.toFixed(1)}`
      ).join("L");

      line += "M" + p;
      area += `M${seg[0][0].toFixed(1)},${H}L${p}L${seg[seg.length - 1][0].toFixed(1)},${H}Z`;
    }

    seg = [];
  };

  for (const p of xy) {
    if (p) seg.push(p);
    else flush();
  }

  flush();

  return { line, area };
}

class ProxmoxGraphCard extends HTMLElement {
  constructor() {
    super();

    this.attachShadow({ mode: "open" });

    this._history = {};
    this._historyKey = "";
    this._historyAt = 0;
    this._busy = false;
    this._ids = new Set();
    this._dirty = true;
    this._rendering = false;

    this.shadowRoot.innerHTML = `
      <style>
        :host {
          display: block;
          color: var(--primary-text-color);
        }

        ha-card {
          padding: 16px;
          overflow: hidden;
        }

        .heading {
          font-size: var(--ha-font-size-xl, 20px);
          font-weight: 600;
          margin: 0 0 14px;
        }

        .group {
          margin: 0 0 16px;
        }

        .name {
          font-weight: 600;
          font-size: 14px;
          margin: 0 0 8px;
          display: flex;
          gap: 8px;
          align-items: center;
        }

        .kind {
          font-size: 11px;
          color: var(--secondary-text-color);
          font-weight: 500;
          text-transform: uppercase;
        }

        .graphs {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 10px;
        }

        .sp {
          min-width: 0;
          border-radius: 10px;
          background: var(--secondary-background-color);
          padding: 9px 10px;
          cursor: pointer;
          transition: background 0.15s ease;
        }

        .sp:hover {
          background: var(--secondary-background-color);
          filter: brightness(0.96);
        }

        .sp:focus-visible {
          outline: 2px solid var(--primary-color);
          outline-offset: 2px;
        }

        .sl {
          display: flex;
          justify-content: space-between;
          gap: 6px;
          font-size: 12px;
          color: var(--secondary-text-color);
          margin-bottom: 5px;
        }

        .value {
          color: var(--primary-text-color);
          font-weight: 600;
        }

        svg {
          display: block;
          width: 100%;
          height: 44px;
          overflow: visible;
          pointer-events: none;
        }

        .sa {
          fill: var(--graph-color, var(--accent-color, #03a9f4));
          opacity: .17;
        }

        .sk {
          fill: none;
          stroke: var(--graph-color, var(--accent-color, #03a9f4));
          stroke-width: 1.6;
          vector-effect: non-scaling-stroke;
        }

        .empty {
          color: var(--secondary-text-color);
          padding: 12px 0;
        }

        .foot {
          font-size: 11px;
          color: var(--secondary-text-color);
          margin-top: 5px;
        }

        .section-separator {
          border-top: 1px solid var(--divider-color);
          margin: 18px 0;
        }

        @media(max-width: 420px) {
          .graphs {
            grid-template-columns: 1fr;
          }

          .sp svg {
            height: 38px;
          }
        }
      </style>

      <ha-card>
        <div class="heading"></div>
        <div class="content"></div>
      </ha-card>
    `;

    this._heading = this.shadowRoot.querySelector(".heading");
    this._content = this.shadowRoot.querySelector(".content");

    // Gestion centralisée des clics CPU / RAM.
    this._content.addEventListener("click", event => {
      const target = event.target.closest("[data-entity-id]");
      if (!target) return;

      const entityId = target.dataset.entityId;
      if (entityId) this._openMoreInfo(entityId);
    });

    this._content.addEventListener("keydown", event => {
      if (event.key !== "Enter" && event.key !== " ") return;

      const target = event.target.closest("[data-entity-id]");
      if (!target) return;

      event.preventDefault();

      const entityId = target.dataset.entityId;
      if (entityId) this._openMoreInfo(entityId);
    });
  }

  setConfig(config) {
    if (!config || typeof config !== "object") {
      throw new Error("Configuration invalide");
    }

    this._cfg = {
      title: "Proxmox · Historique",
      history_hours: 24,
      refresh_minutes: 5,
      show_nodes: true,
      show_qemu: true,
      show_lxc: true,
      ...config
    };

    this._historyKey = "";
    this._dirty = true;

    if (this._hass) this._render();

    if (this.isConnected) {
      this._startTimer();
    }
  }

  set hass(hass) {
    const prev = this._hass;
    this._hass = hass;

    if (!prev || !this._ids) {
      this._dirty = true;
      this._render();
      return;
    }

    // Les registres d'entités ou d'appareils ont changé.
    if (
      hass.entities !== prev.entities ||
      hass.devices !== prev.devices
    ) {
      this._dirty = true;
      this._render();
      return;
    }

    // Aucun changement sur les capteurs utilisés par la carte.
    if (
      !this._dirty &&
      ![...this._ids].some(
        id => hass.states[id] !== prev.states[id]
      )
    ) {
      return;
    }

    this._dirty = false;
    this._render();
  }

  connectedCallback() {
    this._startTimer();

    if (this._hass) this._render();
  }

  disconnectedCallback() {
    clearInterval(this._timer);
  }

  _startTimer() {
    clearInterval(this._timer);

    const minutes = Math.max(
      1,
      Number(this._cfg?.refresh_minutes) || 5
    );

    this._timer = setInterval(
      () => this._loadHistory(true),
      minutes * 60000
    );
  }

  getCardSize() {
    return Math.max(3, Math.ceil((this.offsetHeight || 300) / 50));
  }

  _openMoreInfo(entityId) {
    if (!entityId) return;

    this.dispatchEvent(
      new CustomEvent("hass-more-info", {
        detail: { entityId },
        bubbles: true,
        composed: true
      })
    );
  }

  _sensorValue(entityId) {
    return nval(this._hass?.states?.[entityId]?.state);
  }

  _memoryOverride(item) {
    const cfg = this._cfg.memory_sensors?.[String(item.vmid)];

    if (!cfg) return null;

    const percent = this._sensorValue(cfg.percent);
    const used = this._sensorValue(cfg.use);
    const free = this._sensorValue(cfg.free);

    let pct = percent;

    if (pct === null && used !== null && free !== null && used + free > 0) {
      pct = used / (used + free) * 100;
    }

    return {
      pct: pct === null ? null : clamp(pct),
      used,
      free,
      entity: cfg.percent || cfg.use || cfg.free
    };
  }

  _metrics(item) {
    const h = this._hass;
    const r = item.roles;

    const cpuId = r.cpu?.entity_id;

    const memOverride = item.kind === "qemu"
      ? this._memoryOverride(item)
      : null;

    const memId =
      memOverride?.entity ||
      r.mem_pct?.entity_id ||
      r.mem_used?.entity_id;

    let cpu = this._sensorValue(cpuId);

    if (
      cpu !== null &&
      cpu <= 1 &&
      h.states[cpuId]?.attributes?.unit_of_measurement === ""
    ) {
      cpu *= 100;
    }

    let ram = memOverride?.pct;

    if (ram === null || ram === undefined) {
      ram = this._sensorValue(r.mem_pct?.entity_id);

      if (ram === null) {
        const used = this._sensorValue(r.mem_used?.entity_id);
        const total = this._sensorValue(r.mem_total?.entity_id);

        ram = used !== null && total > 0
          ? used / total * 100
          : null;
      }
    }

    return {
      cpu: cpu === null ? null : clamp(cpu),
      ram: ram === null ? null : clamp(ram),
      cpuId,
      memId
    };
  }

  _render() {
    if (!this._cfg || !this._hass) return;

    this._heading.textContent = this._cfg.title;

    const data = classify(this._hass, this._cfg);

    if (!data) {
      this._content.innerHTML =
        '<div class="empty">Registres Home Assistant indisponibles.</div>';
      return;
    }

    this._ids = data.ids;
    this._dirty = false;

    const nodes = this._cfg.show_nodes ? data.nodes : [];
    const guests = [
      ...(this._cfg.show_qemu ? data.qemu : []),
      ...(this._cfg.show_lxc ? data.lxc : [])
    ];

    const items = [...nodes, ...guests];

    if (!items.length) {
      this._content.innerHTML =
        '<div class="empty">Aucun équipement Proxmox détecté. Vérifie que les entités de Proxmox Custom VE sont activées.</div>';
      return;
    }

    const renderItem = item => {
      const m = this._metrics(item);

      const cpuPts = this._history[m.cpuId] || null;
      const ramPts = this._history[m.memId] || null;

      const cpuPath = cpuPts
        ? svgPaths(cpuPts)
        : { line: "", area: "" };

      const ramPath = ramPts
        ? svgPaths(ramPts)
        : { line: "", area: "" };

      const kind =
        item.kind === "node" ? "Nœud PVE" :
        item.kind === "qemu" ? "VM" : "LXC";

      const ramCfg =
        item.kind === "qemu" &&
        this._cfg.memory_sensors?.[String(item.vmid)];

      const cpuLabel =
        m.cpu === null ? "—" : `${m.cpu.toFixed(1)} %`;

      const ramLabel =
        m.ram === null ? "—" : `${m.ram.toFixed(1)} %`;

      const cpuClick = m.cpuId
        ? `data-entity-id="${esc(m.cpuId)}" tabindex="0" role="button" aria-label="Afficher le capteur CPU"`
        : "";

      const ramClick = m.memId
        ? `data-entity-id="${esc(m.memId)}" tabindex="0" role="button" aria-label="Afficher le capteur RAM"`
        : "";

      return `
        <section class="group">
          <div class="name">
            ${esc(item.name)}
            ${item.vmid ? ` <span class="kind">#${esc(item.vmid)}</span>` : ""}
            <span class="kind">${kind}</span>
          </div>

          <div class="graphs">
            <div class="sp" ${cpuClick}>
              <div class="sl">
                <span>CPU · ${this._cfg.history_hours} h</span>
                <span class="value">${cpuLabel}</span>
              </div>

              <svg viewBox="0 0 120 36" preserveAspectRatio="none">
                <path class="sa" d="${cpuPath.area}"></path>
                <path class="sk" d="${cpuPath.line}"></path>
              </svg>
            </div>

            <div class="sp" ${ramClick}>
              <div class="sl">
                <span>RAM · ${this._cfg.history_hours} h</span>
                <span class="value">${ramLabel}</span>
              </div>

              <svg viewBox="0 0 120 36" preserveAspectRatio="none">
                <path class="sa" d="${ramPath.area}"></path>
                <path class="sk" d="${ramPath.line}"></path>
              </svg>

              ${ramCfg ? '<div class="foot">RAM via capteurs Home Assistant</div>' : ""}
            </div>
          </div>
        </section>
      `;
    };

    const nodeHtml = nodes.map(renderItem).join("");
    const guestHtml = guests.map(renderItem).join("");

    // Séparation entre le nœud PVE et les VM / LXC.
    const separator =
      nodes.length && guests.length
        ? '<div class="section-separator"></div>'
        : "";

    this._content.innerHTML =
      nodeHtml + separator + guestHtml;

    this._loadHistory();
  }

  async _loadHistory(force = false) {
    const h = this._hass;
    const cfg = this._cfg;

    if (!h?.callWS || !cfg) return;

    const data = classify(h, cfg);
    if (!data) return;

    const items = [...data.nodes, ...data.qemu, ...data.lxc];
    const ids = new Set();

    for (const item of items) {
      if (item.roles.cpu?.entity_id) {
        ids.add(item.roles.cpu.entity_id);
      }

      const over = item.kind === "qemu"
        ? cfg.memory_sensors?.[String(item.vmid)]
        : null;

      if (over?.percent) {
        ids.add(over.percent);
      } else if (over?.use) {
        ids.add(over.use);
      } else if (item.roles.mem_pct?.entity_id) {
        ids.add(item.roles.mem_pct.entity_id);
      } else if (item.roles.mem_used?.entity_id) {
        ids.add(item.roles.mem_used.entity_id);
      }
    }

    const list = [...ids];

    if (!list.length) return;

    const hours = Math.max(
      1,
      Math.min(168, Number(cfg.history_hours) || 24)
    );

    const key = list.slice().sort().join("|") + "|" + hours;

    if (
      !force &&
      key === this._historyKey &&
      Date.now() - this._historyAt < 300000
    ) {
      return;
    }

    if (this._busy) return;

    this._busy = true;

    try {
      const end = new Date();
      const start = new Date(end.getTime() - hours * 3600000);

      const res = await h.callWS({
        type: "history/history_during_period",
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        entity_ids: list,
        include_start_time_state: true,
        significant_changes_only: false,
        minimal_response: true,
        no_attributes: true
      });

      const N = 48;
      const t0 = start.getTime();
      const step = (end.getTime() - t0) / N;
      const out = {};

      for (const id of list) {
        const ev = (res?.[id] || [])
          .map(e => ({
            t: (e.lu ?? Date.parse(e.last_updated) / 1000) * 1000,
            v: Number(e.s ?? e.state)
          }))
          .filter(e => Number.isFinite(e.t) && Number.isFinite(e.v))
          .sort((a, b) => a.t - b.t);

        if (!ev.length) continue;

        const pts = [];
        let j = 0;
        let last = null;

        for (let i = 0; i < N; i++) {
          const te = t0 + (i + 1) * step;
          let sum = 0;
          let cnt = 0;

          while (j < ev.length && ev[j].t <= te) {
            sum += ev[j].v;
            cnt++;
            last = ev[j].v;
            j++;
          }

          pts.push(cnt ? sum / cnt : last);
        }

        const state = h.states[id];
        const unit = state?.attributes?.unit_of_measurement;

        const isPercent =
          unit === "%" ||
          id.endsWith("_percent") ||
          id.endsWith("_use_percent");

        out[id] = isPercent
          ? pts.map(v => v === null ? null : clamp(v))
          : pts;
      }

      this._history = out;
      this._historyKey = key;
      this._historyAt = Date.now();

    } catch (err) {
      console.warn("[proxmox-graph-card] Historique indisponible", err);

    } finally {
      this._busy = false;
      this._renderGraphsOnly();
    }
  }

  _renderGraphsOnly() {
    if (this._rendering) return;

    this._rendering = true;
    this._render();
    this._rendering = false;
  }
}

if (!customElements.get("proxmox-graph-card")) {
  customElements.define("proxmox-graph-card", ProxmoxGraphCard);
}

window.customCards = window.customCards || [];

if (!window.customCards.some(c => c.type === "proxmox-graph-card")) {
  window.customCards.push({
    type: "proxmox-graph-card",
    name: "Proxmox Graph Card",
    description: `CPU and RAM history for Proxmox nodes, VMs and LXC (v${VERSION})`
  });
}
