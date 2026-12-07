import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { directions, priorities, Rejection } from "../../domain/interlock.js";

const assets = new Map([
  ["/", ["text/html", "index.html"]],
  ["/app.js", ["text/javascript", "app.js"]],
  ["/styles.css", ["text/css", "styles.css"]],
]);

const validId = (value) =>
  typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
const token = (value) =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value);
function requireValue(condition, message) {
  if (!condition) throw new Rejection(message, 400);
}
function allowFields(body, keys) {
  requireValue(
    Object.keys(body).every((key) => keys.includes(key)),
    "Unexpected request field.",
  );
}
function validTimestamp(value) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(
      value,
    ) ||
    !Number.isFinite(Date.parse(value))
  )
    return false;
  const date = value.slice(0, 10);
  return new Date(date + "T00:00:00Z").toISOString().startsWith(date + "T");
}
function send(response, status, payload) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(payload));
}
async function readBody(request) {
  requireValue(
    /^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? ""),
    "Expected application/json.",
  );
  const parts = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length <= 16384) parts.push(chunk);
  }
  if (length > 16384) throw new Rejection("Request body exceeds 16 KB.", 413);
  let body;
  try {
    body = JSON.parse(Buffer.concat(parts));
  } catch {
    throw new Rejection("Invalid JSON.", 400);
  }
  requireValue(
    body && typeof body === "object" && !Array.isArray(body),
    "Expected a JSON object.",
  );
  return body;
}
export function createHttpServer(service, publicDir) {
  async function handle(request, response) {
    try {
      const url = new URL(request.url, "http://localhost");
      const path = url.pathname;
      const method = request.method;
      if (method === "GET" && assets.has(path)) {
        const [type, file] = assets.get(path);
        const content = readFileSync(new URL(file, publicDir));
        response.writeHead(200, {
          "Content-Type": type + "; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
        });
        return response.end(content);
      }
      if (method === "GET" && path === "/api/junctions")
        return send(response, 200, service.listJunctions());
      const route = path.match(
        /^\/api\/junctions\/([a-z0-9-]+)(?:\/(history|commands))?$/,
      );
      if (method === "GET" && route) {
        if (!route[2])
          return send(response, 200, service.getJunction(route[1]));
        if (route[2] === "history") {
          const filters = Object.fromEntries(url.searchParams);
          filters.limit = Number(filters.limit ?? 30);
          filters.before = Number(filters.before ?? Number.MAX_SAFE_INTEGER);
          requireValue(
            Number.isSafeInteger(filters.limit) &&
              filters.limit >= 1 &&
              filters.limit <= 100,
            "Limit must be 1–100.",
          );
          requireValue(
            Number.isSafeInteger(filters.before) && filters.before > 0,
            "Invalid cursor.",
          );
          requireValue(
            !filters.direction || directions.includes(filters.direction),
            "Invalid direction.",
          );
          requireValue(
            !filters.mode ||
              ["AUTOMATIC", "MANUAL", "EMERGENCY", "DEGRADED"].includes(
                filters.mode,
              ),
            "Invalid mode.",
          );
          return send(response, 200, service.listHistory(route[1], filters));
        }
      }

      if (
        method === "POST" &&
        (path === "/api/junctions" ||
          path === "/api/telemetry/events" ||
          path === "/api/controller/ack" ||
          route?.[2] === "commands")
      ) {
        const body = await readBody(request);
        if (path === "/api/junctions") {
          allowFields(body, ["id", "name"]);
          requireValue(
            validId(body.id),
            "Use a lowercase junction ID with letters, digits or hyphens.",
          );
          requireValue(
            typeof body.name === "string" &&
              body.name.trim().length > 0 &&
              body.name.trim().length <= 80,
            "Enter a junction name (1–80 characters).",
          );
          return send(response, 201, service.createJunction(body));
        }
        if (path === "/api/telemetry/events") {
          allowFields(body, [
            "junction_id",
            "event_id",
            "vehicle_id",
            "event_type",
            "vehicle_type",
            "direction",
            "sequence_no",
            "timestamp",
          ]);
          requireValue(
            validId(body.junction_id) &&
              token(body.event_id) &&
              token(body.vehicle_id),
            "Invalid junction, event or vehicle ID.",
          );
          requireValue(
            ["VEHICLE_ARRIVED", "VEHICLE_CLEARED"].includes(body.event_type),
            "Invalid event type.",
          );
          requireValue(
            typeof body.vehicle_type === "string" &&
              Object.hasOwn(priorities, body.vehicle_type) &&
              directions.includes(body.direction),
            "Invalid vehicle type or direction.",
          );
          requireValue(
            Number.isSafeInteger(body.sequence_no) &&
              body.sequence_no >= 0 &&
              body.sequence_no < Number.MAX_SAFE_INTEGER,
            "Invalid sequence number.",
          );
          requireValue(
            validTimestamp(body.timestamp),
            "Use a valid ISO timestamp with timezone.",
          );
          const result = service.recordTelemetry(body);
          return send(response, result === "accepted" ? 202 : 200, { result });
        }
        if (path === "/api/controller/ack") {
          allowFields(body, [
            "junction_id",
            "status",
            "command_id",
            "delay_ms",
          ]);
          requireValue(validId(body.junction_id), "Invalid junction ID.");
          requireValue(
            ["ACK", "NACK", "OFFLINE", "DELAYED_ACK"].includes(body.status),
            "Invalid controller response.",
          );
          requireValue(
            body.command_id === undefined || token(body.command_id),
            "Invalid command ID.",
          );
          requireValue(
            body.status === "DELAYED_ACK"
              ? Number.isSafeInteger(body.delay_ms) &&
                  body.delay_ms >= 0 &&
                  body.delay_ms <= 60000
              : body.delay_ms === undefined,
            "Delay must be 0–60000 ms and requires DELAYED_ACK.",
          );
          return send(response, 200, service.respondToController(body));
        }
        allowFields(body, ["type", "direction"]);
        requireValue(
          body.type === "MANUAL_GREEN_REQUEST"
            ? directions.includes(body.direction)
            : body.type === "RETURN_TO_AUTOMATIC" &&
                body.direction === undefined,
          "Invalid operator command.",
        );
        return send(response, 202, service.submitCommand(route[1], body));
      }
      throw new Rejection("Route not found.", 404);
    } catch (error) {
      if (error instanceof Rejection)
        return send(response, error.status, { error: error.message });
      console.error(error);
      send(response, 500, { error: "Internal server error." });
    }
  }
  return createServer(handle);
}
