const $ = (id) => document.getElementById(id);
const directions = { NORTH_SOUTH: "North / South", EAST_WEST: "East / West" };
const eventTypes = [
  "JUNCTION_CREATED",
  "VEHICLE_ARRIVED",
  "VEHICLE_CLEARED",
  "STALE_TELEMETRY",
  "MANUAL_GREEN_REQUEST",
  "RETURN_TO_AUTOMATIC",
  "MANUAL_EXPIRED",
  "COMMAND_REJECTED",
  "CONTROLLER_COMMAND",
  "COMMAND_SUPERSEDED",
  "ACK",
  "ACK_SCHEDULED",
  "NACK",
  "OFFLINE",
  "ACK_TIMEOUT",
  "CONTROLLER_RESTORED",
  "PROCESS_RESTART",
  "RECOVERY_COMPLETE",
];
for (const type of eventTypes)
  $("filter-type").add(new Option(type.replaceAll("_", " "), type));
const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
let selected = "";
let junction;
let recent = [];
let older = [];
let cursor;
let paging = false;
let context = 0;
let polling = false;
let busy = false;
let connected = false;

async function api(path, body) {
  const signal = AbortSignal.timeout(4000);
  try {
    const options =
      body === undefined
        ? { cache: "no-store" }
        : {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          };
    const response = await fetch("/api" + path, { ...options, signal });
    const json = await response.json();
    if (!response.ok) throw new Error(json.error ?? "Request failed.");
    return json;
  } catch (error) {
    if (signal.aborted) {
      throw new Error(
        body === undefined
          ? "The backend did not respond."
          : "Request timed out. Check the live state or audit log before retrying.",
      );
    }
    throw error;
  }
}

function message(id, text) {
  $(id).textContent = text;
  $(id).hidden = !text;
}

function cell(row, value, color) {
  const element = row.insertCell();
  element.textContent = value;
  if (color) {
    element.className = "signal";
    element.dataset.color = color;
  }
  return element;
}

function setOptions(select, options) {
  const unchanged =
    select.options.length === options.length &&
    options.every(
      (option, index) =>
        select.options[index].value === option.value &&
        select.options[index].text === option.text,
    );
  if (!unchanged) select.replaceChildren(...options);
}

function renderHistory() {
  const table = $("history");
  table.replaceChildren();
  const rows = new Map([...recent, ...older].map((row) => [row.id, row]));
  for (const item of [...rows.values()].sort((a, b) => b.id - a.id)) {
    const row = table.insertRow();
    cell(row, clock.format(item.timestamp));
    cell(row, item.type.replaceAll("_", " "));
    cell(row, directions[item.direction] ?? "—");
    cell(row, item.mode);
    const details = item.details;
    const summary = details.vehicle_type
      ? details.vehicle_type.replaceAll("_", " ") + " · " + details.vehicle_id
      : (details.reason ??
        details.color ??
        (details.delay_ms === undefined ? "—" : details.delay_ms + " ms"));
    const detailCell = cell(row, summary);
    if (Object.keys(details).length) detailCell.title = JSON.stringify(details);
  }
  if (!rows.size) cell(table.insertRow(), "No matching events.").colSpan = 5;
  $("older").hidden = !cursor;
  $("history-live").hidden = !paging;
}

function renderControls() {
  const transitioning =
    junction &&
    (junction.pending ||
      Object.values(junction.actual_signals).includes("YELLOW"));
  $("operations").disabled = !junction || !connected || busy;
  $("create").querySelector('button[type="submit"]').disabled =
    !connected || busy;
  $("junction").disabled = !selected || busy;
  $("manual").disabled = Boolean(
    transitioning ||
    junction?.recovering ||
    junction?.operating_mode === "EMERGENCY",
  );
  $("ack").disabled =
    !junction?.pending && junction?.controller_status === "ONLINE";
  $("nack").disabled = !junction?.pending;
  $("delayed").disabled = !junction?.pending;
  const candidates = junction?.queued_vehicles ?? [];
  const previous = $("vehicle-to-clear").value;
  setOptions(
    $("vehicle-to-clear"),
    candidates.map(
      (event) =>
        new Option(
          event.vehicle_type.replaceAll("_", " ") +
            " · " +
            directions[event.direction],
          event.vehicle_id,
        ),
    ),
  );
  if (candidates.some((event) => event.vehicle_id === previous))
    $("vehicle-to-clear").value = previous;
  $("clear").disabled = !candidates.length;
}

function renderState() {
  if (!junction) return renderControls();
  $("name").textContent = junction.name;
  $("mode").textContent = junction.mode;
  $("mode").dataset.kind =
    junction.mode === "DEGRADED"
      ? "warn"
      : junction.mode === "EMERGENCY"
        ? "bad"
        : "";
  $("signals").replaceChildren();
  Object.entries(directions).forEach(([direction, name], index) => {
    const row = $("signals").insertRow();
    const actual = junction.actual_signals[direction];
    const desired = junction.desired_signals[direction];
    cell(row, name);
    cell(row, junction.queues[direction].count);
    cell(row, desired, desired);
    cell(row, actual, actual);
    const light = $(index ? "light-ew" : "light-ns");
    light.dataset.color = actual;
    light.title = name + " actual signal: " + actual;
  });
  $("controller").textContent =
    "Controller " +
    junction.controller_status.replaceAll("_", " ").toLowerCase() +
    (junction.pending
      ? " · awaiting " +
        junction.pending.color.toLowerCase() +
        " acknowledgement"
      : "") +
    (junction.mode === "DEGRADED"
      ? " · scheduling mode " + junction.operating_mode.toLowerCase()
      : "");
  renderControls();
}

function historyPath(id, before) {
  const params = new URLSearchParams();
  for (const field of ["type", "direction", "mode"]) {
    const filter = $("filter-" + field).value;
    if (filter) params.set(field, filter);
  }
  if (before) params.set("before", before);
  return "/junctions/" + id + "/history?" + params;
}

function changeJunction(id) {
  selected = id;
  junction = undefined;
  $("name").textContent = "Loading junction…";
  $("signals").replaceChildren();
  $("controller").textContent = "";
  $("mode").textContent = "Waiting";
  for (const light of ["light-ns", "light-ew"]) delete $(light).dataset.color;
  resetHistory();
  renderControls();
}

function resetHistory() {
  context++;
  recent = [];
  older = [];
  cursor = undefined;
  paging = false;
  renderHistory();
}

async function refresh() {
  if (polling) return;
  polling = true;
  try {
    const junctions = await api("/junctions");
    if (!selected || !junctions.some((item) => item.id === selected))
      changeJunction(junctions[0]?.id ?? "");
    const options = junctions.map((item) => new Option(item.name, item.id));
    setOptions($("junction"), options);
    $("junction").value = selected;
    if (selected) {
      junction = junctions.find((item) => item.id === selected);
      renderState();
      if (!paging) {
        const revision = context;
        const page = await api(historyPath(selected));
        if (revision === context && !paging) {
          recent = page.items;
          cursor = page.next_before;
          renderHistory();
        }
      }
    }
    connected = true;
    $("connection").textContent = "● Live";
    $("connection").dataset.kind = "";
    $("offline-banner").hidden = true;
  } catch {
    connected = false;
    $("connection").textContent = "Backend offline";
    $("connection").dataset.kind = "bad";
    $("offline-banner").hidden = false;
  } finally {
    polling = false;
    renderControls();
  }
}

async function action(callback) {
  if (busy) return;
  busy = true;
  message("error", "");
  message("notice", "");
  renderControls();
  try {
    await callback();
  } catch (error) {
    message("error", error.message);
  } finally {
    busy = false;
    renderControls();
    await refresh();
  }
}

function intent(type, direction) {
  return api("/junctions/" + selected + "/commands", { type, direction });
}
function newVehicle(type, direction) {
  return {
    junction_id: selected,
    event_id: crypto.randomUUID(),
    vehicle_id: crypto.randomUUID(),
    event_type: "VEHICLE_ARRIVED",
    vehicle_type: type,
    direction,
    sequence_no: 1,
    timestamp: new Date().toISOString(),
  };
}
const arrive = (event) => api("/telemetry/events", event);

$("junction").onchange = () => {
  changeJunction($("junction").value);
  refresh();
};
$("new-junction").onclick = () => {
  $("create").hidden = !$("create").hidden;
};
$("create").onsubmit = (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.currentTarget));
  action(async () => {
    const created = await api("/junctions", data);
    changeJunction(created.id);
    $("create").reset();
    $("create").hidden = true;
  });
};
$("arrive").onclick = () =>
  action(() =>
    arrive(newVehicle($("vehicle-type").value, $("direction").value)),
  );
$("emergency").onclick = () =>
  action(() => arrive(newVehicle("EMERGENCY", $("direction").value)));
$("clear").onclick = () =>
  action(async () => {
    const event = junction.queued_vehicles.find(
      (vehicle) => vehicle.vehicle_id === $("vehicle-to-clear").value,
    );
    if (!event) return;
    await api("/telemetry/events", {
      ...event,
      junction_id: selected,
      event_id: crypto.randomUUID(),
      event_type: "VEHICLE_CLEARED",
      sequence_no: event.sequence_no + 1,
      timestamp: new Date().toISOString(),
    });
  });
$("manual").onclick = () =>
  action(() => intent("MANUAL_GREEN_REQUEST", $("direction").value));
$("auto").onclick = () => action(() => intent("RETURN_TO_AUTOMATIC"));
for (const [button, status] of Object.entries({
  ack: "ACK",
  nack: "NACK",
  offline: "OFFLINE",
  delayed: "DELAYED_ACK",
})) {
  $(button).onclick = () =>
    action(() =>
      api("/controller/ack", {
        junction_id: selected,
        status,
        command_id: status === "OFFLINE" ? undefined : junction.pending?.id,
        delay_ms:
          status === "DELAYED_ACK" ? Number($("delay").value) : undefined,
      }),
    );
}
$("stress").onclick = () =>
  action(async () => {
    const truck = newVehicle("TRUCK", "NORTH_SOUTH");
    const results = await Promise.allSettled([
      arrive(truck),
      arrive(newVehicle("EMERGENCY", "EAST_WEST")),
      intent("MANUAL_GREEN_REQUEST", "NORTH_SOUTH"),
      arrive(newVehicle("FORKLIFT", "EAST_WEST")),
      api("/telemetry/events", truck),
    ]);
    const rejected = results.filter((result) => result.status === "rejected");
    message(
      "notice",
      5 -
        rejected.length +
        " of 5 requests handled" +
        (rejected.length
          ? " · " + rejected.map((result) => result.reason.message).join(" · ")
          : "."),
    );
  });
for (const field of ["type", "direction", "mode"]) {
  $("filter-" + field).onchange = () => {
    resetHistory();
    refresh();
  };
}
$("older").onclick = async () => {
  const revision = context;
  paging = true;
  renderHistory();
  $("older").disabled = true;
  try {
    const page = await api(historyPath(selected, cursor));
    if (revision !== context) return;
    older.push(...page.items);
    cursor = page.next_before;
    renderHistory();
  } catch (error) {
    message("error", error.message);
  } finally {
    $("older").disabled = false;
  }
};
$("history-live").onclick = () => {
  resetHistory();
  refresh();
};
refresh();
setInterval(refresh, 350);
