const groups = {
  routing: {
    quality: "Misrouting and sample coverage", coverage: "Sample coverage by tier", effective: "Effective sample size",
    disagreements: "Sample disagreements", unknown: "Unknown outcomes by reason", classifier: "Classifier input omissions by reason",
    references: "Shadow jobs and costs", review_strategies: "Review routing strategies", planning_strategies: "Task planning strategies",
  },
  search: {
    overview: "Cache hit rates and latency", lookups: "Snapshot lookups", builds: "Snapshot builds", queries: "Query results",
    latency: "Search latency", plans: "Search plans", incremental: "Incremental builds", expiry: "Snapshot expiry",
    validation: "Index validation", capacity: "Hourly cache inventory",
  },
};
const steps = { auto: "Automatic", "5m": "5 minutes", "15m": "15 minutes", "1h": "1 hour", "6h": "6 hours", "1d": "1 day" };
const headings = { ratio: "Rates", count: "Counts", ms: "Latency", bytes: "Logical capacity", microdollars: "Known costs" };
const colors = ["#60a5fa", "#4ade80", "#fbbf24", "#f472b6", "#a78bfa", "#2dd4bf",
  "#fb923c", "#f87171", "#a3e635", "#38bdf8", "#e879f9", "#e2e8f0"];
const dashStyles = [[], [6, 3], [2, 3]];

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function point(bucket, id) {
  const cell = bucket.values[id];
  return cell && typeof cell === "object" ? cell : { value: cell ?? null };
}

function axisValue(value, unit) {
  return unit === "microdollars" ? Number(value) / 1_000_000 : Number(value);
}

function formatValue(value, unit, locale, exact = false) {
  if (unit === "ratio") return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 }).format(Number(value));
  if (unit === "microdollars") return new Intl.NumberFormat(locale, { style: "currency", currency: "USD", maximumFractionDigits: 6 }).format(value);
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  if (unit === "ms") return value >= 1000 ? number.format(value / 1000) + " s" : number.format(value) + " ms";
  if (unit !== "bytes") return number.format(value);
  if (exact) return new Intl.NumberFormat(locale).format(BigInt(value)) + " B";
  let bytes = Number(value);
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let exponent = 0;
  while (bytes >= 1024 && exponent < units.length - 1) { bytes /= 1024; exponent++; }
  return number.format(bytes) + " " + units[exponent];
}

function scaleCeiling(value, unit) {
  if (unit === "ratio") return 1;
  if (!value) return 1;
  const base = 10 ** Math.floor(Math.log10(value));
  return ([1, 2, 5, 10].find(tick => value <= base * tick) ?? 10) * base;
}

function ranges(buckets, included, render) {
  let first = -1;
  for (let index = 0; index <= buckets.length; index++) {
    if (index < buckets.length && included(buckets[index])) {
      if (first < 0) first = index;
    } else if (first >= 0) {
      render(first, index);
      first = -1;
    }
  }
}

function draw(canvas, data, unit, metrics, cursor, locale) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const density = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * density);
  canvas.height = Math.round(height * density);
  const context = canvas.getContext("2d");
  if (!context) return;
  context.scale(density, density);
  const { window: { from, to }, buckets } = data;
  const theme = getComputedStyle(canvas);
  const muted = theme.getPropertyValue("--muted");
  const grid = theme.getPropertyValue("--border");
  const left = width > 440 ? 65 : 52;
  const right = width - 14;
  const top = 11;
  const bottom = height - 29;
  const xTime = (time) => left + (time - from) / (to - from) * (right - left);
  const x = (index) => xTime((buckets[index].from + buckets[index].to) / 2);
  let max = 0;
  for (const bucket of buckets) for (const { id } of metrics) {
    const value = point(bucket, id);
    max = Math.max(max, axisValue(value.value, unit), value.upper ?? 0);
  }
  const ceiling = scaleCeiling(max, unit);
  const y = (value) => bottom - value / ceiling * (bottom - top);
  context.font = "11px system-ui, sans-serif";
  context.fillStyle = muted;
  context.strokeStyle = grid;
  context.textAlign = "right";
  for (let tick = 0; tick <= 4; tick++) {
    const amount = ceiling * tick / 4;
    const yAt = y(amount);
    context.beginPath();
    context.moveTo(left, yAt);
    context.lineTo(right, yAt);
    context.stroke();
    if (unit !== "count" || ceiling >= 4 || tick === 0 || tick === 4) context.fillText(formatValue(amount, unit, locale), left - 7, yAt + 4);
  }
  const date = new Intl.DateTimeFormat(locale, (to - from) > 86_400_000
    ? { month: "short", day: "numeric" } : { hour: "2-digit", minute: "2-digit" });
  const endpointDate = to - from >= 43_200_000 && to - from <= 86_400_000
    ? new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
    : date;
  const ticks = width > 460 ? 5 : 3;
  for (let tick = 0; tick < ticks; tick++) {
    context.textAlign = tick === 0 ? "left" : tick === ticks - 1 ? "right" : "center";
    const time = from + (to - from) * tick / (ticks - 1);
    context.fillText((tick === 0 || tick === ticks - 1 ? endpointDate : date).format(time), xTime(time), height - 9);
  }

  context.save();
  context.beginPath();
  context.rect(left - 4, top - 4, right - left + 8, bottom - top + 8);
  context.clip();
  for (const { id, color, dash } of metrics) {
    const valueAt = (index) => point(buckets[index], id);
    context.fillStyle = color + "36";
    ranges(buckets, (bucket) => point(bucket, id).upper != null, (first, end) => {
      if (end - first === 1) {
        const value = valueAt(first);
        const height = Math.max(1, y(value.lower) - y(value.upper));
        context.fillRect(x(first) - 3, y(value.upper), 6, height);
        return;
      }
      context.beginPath();
      context.moveTo(x(first), y(valueAt(first).upper));
      for (let index = first + 1; index < end; index++) context.lineTo(x(index), y(valueAt(index).upper));
      for (let index = end - 1; index >= first; index--) context.lineTo(x(index), y(valueAt(index).lower));
      context.closePath();
      context.fill();
    });
    context.strokeStyle = color;
    context.fillStyle = color;
    context.lineWidth = 2;
    context.setLineDash(dash);
    ranges(buckets, (bucket) => point(bucket, id).value !== null, (first, end) => {
      const valueY = (index) => y(axisValue(valueAt(index).value, unit));
      context.beginPath();
      if (end - first === 1) {
        context.arc(x(first), valueY(first), 2.5, 0, Math.PI * 2);
        context.fill();
      } else {
        context.moveTo(x(first), valueY(first));
        for (let index = first + 1; index < end; index++) context.lineTo(x(index), valueY(index));
        context.stroke();
      }
    });
  }
  context.setLineDash([]);
  if (cursor !== null) {
    context.strokeStyle = muted;
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(x(cursor), top);
    context.lineTo(x(cursor), bottom);
    context.stroke();
  }
  context.restore();
  return (offset) => {
    const time = from + (to - from) * (offset - left) / (right - left);
    const index = buckets.findIndex(bucket => bucket.to > time);
    return index === -1 ? buckets.length - 1 : index;
  };
}

const stateLabels = { empty: "No recorded activity", outside_retention: "Outside retention", partial: "Partial data" };
const reasonLabels = { no_samples: "No samples", above_histogram: "Above the largest latency bucket",
  insufficient_assessment: "Insufficient routing assessment coverage" };

export function createMetricTrends(root, family, { apiFetch, t, locale, zoom }) {
  const group = root.querySelector("[data-trend-group]");
  const step = root.querySelector("[data-trend-step]");
  const status = root.querySelector("[data-trend-status]");
  const plots = root.querySelector("[data-trend-plots]");
  const details = root.querySelector("[data-trend-details]");
  const preview = root.querySelector("[data-trend-preview]");
  const detailsTime = root.querySelector("[data-trend-details-time]");
  const rows = root.querySelector("[data-trend-rows]");
  const zoomButton = root.querySelector("[data-trend-zoom]");
  const coarseButton = root.querySelector("[data-trend-coarse]");
  const observers = [];
  const off = new Set();
  let frame;
  let canvases = [];
  let query;
  let activeRequest;
  let data;
  let selected = null;
  let hover = null;

  const label = (metric) => {
    const display = metric.literal ? metric.label : t(metric.label);
    return metric.qualifier ? t(metric.qualifier) + " · " + display : display;
  };
  const format = (value, metric) => formatValue(axisValue(value, metric.unit), metric.unit, locale());
  function pointLabel(value, metric, exact) {
    const base = value.value === null ? t(reasonLabels[value.reason] ?? "Unavailable")
      : exact && metric.unit === "bytes" ? formatValue(value.value, "bytes", locale(), true) : format(value.value, metric);
    const notes = [base];
    if (value.lower != null) notes.push(t("95% interval") + " " + format(value.lower, metric) + "–" + format(value.upper, metric));
    if (value.numerator != null) notes.push(formatValue(value.numerator, "count", locale()) + " / " + formatValue(value.denominator, "count", locale()));
    else if (value.denominator != null) notes.push(t("Samples: {count}", { count: formatValue(value.denominator, "count", locale()) }));
    return notes.join(" · ");
  }

  function timeLabel(bucket) {
    const formatter = new Intl.DateTimeFormat(locale(), { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
    return formatter.format(bucket.from) + " – " + formatter.format(bucket.to);
  }

  function bucketNotes(bucket) {
    const notes = [];
    if (stateLabels[bucket.state]) notes.push(t(stateLabels[bucket.state]));
    if (bucket.partial) notes.push(t("Partial time bucket"));
    if (bucket.sampledHour != null) notes.push(t("Inventory hour") + " " + new Date(bucket.sampledHour).toISOString().slice(0, 16).replace("T", " ") + " UTC");
    if (bucket.observedRoots != null) notes.push(t("Measured roots") + " " + bucket.measuredRoots + " / " + bucket.observedRoots);
    return notes.length ? " · " + notes.join(" · ") : "";
  }

  function repaint() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (!data) return;
      for (const chart of canvases) {
        chart.pick = draw(chart.canvas, data, chart.unit, chart.metrics.filter(metric => !off.has(metric.id)), hover ?? selected, locale());
      }
    });
  }

  function showPoint(index) {
    if (hover === index) return;
    hover = index;
    const displayed = index ?? selected;
    const bucket = displayed === null ? undefined : data.buckets[displayed];
    preview.replaceChildren();
    if (bucket) {
      preview.append(element("strong", timeLabel(bucket) + bucketNotes(bucket)));
      for (const metric of data.metrics.filter(item => !off.has(item.id)).slice(0, 6)) {
        preview.append(element("span", label(metric) + " · " + pointLabel(point(bucket, metric.id), metric, false)));
      }
    }
    repaint();
  }

  function select(index) {
    const bucket = data.buckets[index];
    if (!bucket) return;
    selected = index;
    details.hidden = false;
    detailsTime.textContent = timeLabel(bucket) + bucketNotes(bucket) + " · " + new Date(bucket.from).toISOString() + " – " + new Date(bucket.to).toISOString();
    rows.replaceChildren(...data.metrics.map(metric => {
      const row = element("tr");
      const name = element("th", label(metric));
      name.scope = "row";
      row.append(name, element("td", pointLabel(point(bucket, metric.id), metric, true)));
      return row;
    }));
    repaint();
  }

  function clear() {
    for (const observer of observers.splice(0)) observer.disconnect();
    cancelAnimationFrame(frame);
    canvases = [];
    data = undefined;
    hover = null;
    selected = null;
    plots.replaceChildren();
    rows.replaceChildren();
    preview.replaceChildren();
    details.hidden = true;
    coarseButton.hidden = true;
  }

  function render() {
    const byUnit = new Map();
    data.metrics.forEach((metric, index) => {
      const series = { ...metric, color: colors[index % colors.length], dash: dashStyles[index % dashStyles.length] };
      const list = byUnit.get(metric.unit) ?? [];
      list.push(series);
      byUnit.set(metric.unit, list);
    });
    canvases = [...byUnit].map(([unit, metrics]) => {
      const card = element("section", undefined, "trend-card");
      const heading = t(headings[unit]);
      const legend = element("div", undefined, "trend-legend");
      const canvas = element("canvas");
      canvas.tabIndex = 0;
      canvas.setAttribute("aria-label", heading + " · " + t("Use arrow keys to explore and Enter to open details."));
      const chart = { canvas, unit, metrics, pick: undefined };
      for (const metric of metrics) {
        const toggle = element("button", undefined, "btn btn-sm btn-ghost");
        toggle.type = "button";
        const swatch = element("span", undefined, "trend-swatch");
        swatch.style.borderColor = metric.color;
        swatch.style.borderTopStyle = metric.dash.length ? "dashed" : "solid";
        toggle.append(swatch, document.createTextNode(label(metric)));
        toggle.setAttribute("aria-pressed", String(!off.has(metric.id)));
        toggle.onclick = () => {
          if (!off.delete(metric.id)) off.add(metric.id);
          toggle.setAttribute("aria-pressed", String(!off.has(metric.id)));
          repaint();
        };
        legend.append(toggle);
      }
      canvas.addEventListener("pointermove", event => { if (chart.pick) showPoint(chart.pick(event.offsetX)); });
      canvas.addEventListener("pointerleave", () => showPoint(null));
      canvas.addEventListener("click", event => { if (chart.pick) select(chart.pick(event.offsetX)); });
      canvas.addEventListener("focus", () => showPoint(selected ?? 0));
      canvas.addEventListener("blur", () => showPoint(null));
      canvas.addEventListener("keydown", event => {
        const current = hover ?? selected ?? 0;
        const next = { ArrowLeft: current - 1, ArrowRight: current + 1, Home: 0, End: data.buckets.length - 1 }[event.key];
        if (next !== undefined) {
          event.preventDefault();
          showPoint(Math.min(data.buckets.length - 1, Math.max(0, next)));
        } else if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          select(current);
        }
      });
      card.append(element("h4", heading), legend, canvas);
      plots.append(card);
      const observer = new ResizeObserver(repaint);
      observer.observe(canvas);
      observers.push(observer);
      return chart;
    });
    repaint();
  }

  function updateSelects(allowed = Object.keys(steps).slice(1)) {
    const selectedGroup = group.value || Object.keys(groups[family])[0];
    const selectedStep = allowed.includes(step.value) ? step.value : "auto";
    group.replaceChildren(...Object.entries(groups[family]).map(([id, name]) => new Option(t(name), id, false, id === selectedGroup)));
    step.replaceChildren(...["auto", ...allowed].map(id => new Option(t(steps[id]), id, false, id === selectedStep)));
  }

  async function load() {
    if (!query) return;
    activeRequest?.abort();
    const current = new AbortController();
    activeRequest = current;
    clear();
    status.textContent = t("Loading trends…");
    const params = new URLSearchParams(query);
    params.set("group", group.value);
    params.set("step", step.value);
    try {
      let response = await apiFetch("api/admin/stats/" + family + "/series?" + params, { signal: current.signal });
      if (response.status === 400 && step.value !== "auto" && !current.signal.aborted) {
        params.set("step", "auto");
        response = await apiFetch("api/admin/stats/" + family + "/series?" + params, { signal: current.signal });
      }
      if (!response.ok) throw new Error("Trend request failed");
      const result = await response.json();
      if (current.signal.aborted) return;
      data = result;
      if (params.get("step") === "auto") step.value = "auto";
      updateSelects(data.availableSteps);
      const notes = [t("Resolution: {step}", { step: t(steps[data.step]) })];
      if (data.buckets.every(bucket => bucket.state === "empty" || bucket.state === "outside_retention")) notes.push(t("No recorded activity"));
      if (data.collection === "best_effort") notes.push(t("Only recorded search activity is included."));
      else if (!data.coverageKnown) notes.push(t("Only recorded routing activity is included."));
      if (data.truncated) notes.push(t("The hourly inventory only includes the latest retained root samples."));
      status.textContent = notes.join(" · ");
      if (family === "routing" && data.group === "quality" &&
        data.buckets.filter(bucket => point(bucket, "misroute").reason === "insufficient_assessment").length >
          data.buckets.filter(bucket => Number(point(bucket, "eligible").value) > 0).length / 2) {
        const next = { "5m": "1h", "15m": "1h", "1h": "1d", "6h": "1d" }[data.step];
        if (next && data.availableSteps.includes(next)) {
          coarseButton.textContent = t("Use {step} buckets", { step: t(steps[next]) });
          coarseButton.hidden = false;
          coarseButton.onclick = () => { step.value = next; void load(); };
        }
      }
      render();
    } catch {
      if (!current.signal.aborted) status.textContent = t("Trend data is unavailable.");
    }
  }

  group.onchange = () => { off.clear(); void load(); };
  step.onchange = () => { void load(); };
  zoomButton.onclick = () => {
    const bucket = data?.buckets[selected];
    if (bucket) zoom(bucket.from, bucket.to);
  };
  return {
    show(params) { query = params; updateSelects(); root.hidden = false; void load(); },
    hide() { activeRequest?.abort(); query = undefined; clear(); root.hidden = true; },
    reset() { this.hide(); off.clear(); group.value = Object.keys(groups[family])[0]; step.value = "auto"; },
  };
}
