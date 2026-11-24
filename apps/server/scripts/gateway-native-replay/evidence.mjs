import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";

export const maxBodyBytes = 6 * 1024 * 1024;
const maxNodes = 40_000;
const maxDepth = 24;
const maxAuditBytes = 20 * 1024 * 1024;
const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const strings = new Set([
  "assistant",
  "user",
  "developer",
  "system",
  "message",
  "completed",
  "in_progress",
  "text",
  "input_text",
  "output_text",
  "image",
  "input_image",
  "image_url",
  "base64",
  "url",
  "file",
  "function",
  "function_call",
  "function_call_output",
  "tool_use",
  "tool_result",
  "object",
  "string",
  "boolean",
  "integer",
  "number",
  "array",
  "null",
  "custom",
  "namespace",
  "reasoning",
  "reasoning.encrypted_content",
  "auto",
  "low",
  "medium",
  "high",
  "max",
  "xhigh",
  "none",
  "original",
  "default",
  "standard",
  "ephemeral",
  "5m",
  "1h",
  "disabled",
  "enabled",
  "web_search",
  "tool_search",
  "json_schema",
]);
const idFields = new Set(["id", "call_id", "tool_use_id"]);
const mimeTypes = new Set(["image/png", "image/jpeg", "image/svg+xml", "image/gif", "image/webp"]);

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const length = Buffer.alloc(4);
  const checksum = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  checksum.writeUInt32BE(NodeZlib.crc32(body));
  return Buffer.concat([length, body, checksum]);
}

function png(width, height, seed, noisy = false) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = width * 3 + 1;
  const pixels = Buffer.alloc(stride * height);
  let state = seed;
  for (let row = 0; row < height; row++) {
    for (let col = 1; col < stride; col++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      pixels[row * stride + col] = noisy
        ? state & 255
        : (row + (col >> 3) + seed) % 3 === 0
          ? 255
          : 16;
    }
  }
  return Buffer.concat([
    pngHeader,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", NodeZlib.deflateSync(pixels)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const jpeg = Buffer.from(
  "/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAFaADAAQAAAABAAAADQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgADQAVAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAv/aAAwDAQACEQMRAD8A8C8MGbRNEj174fmXRtBuC8Caj4QePwDokpJJkhj8aeJ/M1XUG3KTLpboFZlMkTbbVcnhgzaJokevfD8y6NoNwXgTUfCDx+AdElJJMkMfjTxP5mq6g25SZdLdArMpkibbarmX9mixP7Xvxh1zw/oJi0LVtO0OXVJfEni+IePtbuobaa3g+ySHUjDp6LmZTFNFYpPGsYQSMrybz9mixP7Xvxh1zw/oJi0LVtO0OXVJfEni+IePtbuobaa3g+ySHUjDp6LmZTFNFYpPGsYQSMryb+DEY7Dw9p7VxXLG8rqTtH3rOVvijpK0Y+8rPvEtUtrW8vdS18tdHrrLeWt0uZ2j8K+FrnVNGivPh34Zn1PRGZxFP4N+EEXi/RmYHDiLVfFMqapK4bIkWUbY2ykfyAV0f/CC/EH/AKErxh/4j14Y/wDkivjLxV8fPCPiXWZdW1f4cweMbmRUVtS8Za9rmr6zIFGAst3Y3umQMiD5YwtqpVQASx+Y87/wt74ff9ER8H/+Bfif/wCXld5FktvwVvwX4vq9XZux/9k=",
  "base64",
);

export function makeImages() {
  const image = (name, bytes, mime = "image/png") => ({ name, mime, bytes });
  return {
    alpha: image("alpha", png(21, 13, 1)),
    beta: image("beta", png(29, 17, 2)),
    jpeg: image("jpeg", jpeg, "image/jpeg"),
    svg: image(
      "svg",
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><rect width="12" height="12" fill="blue"/></svg>',
      ),
      "image/svg+xml",
    ),
    oversize: image("oversize", png(896, 896, 15249, true)),
    overDimension: image("over-dimension", png(4097, 1, 3)),
  };
}

export function dataUrl(image) {
  return `data:${image.mime};base64,${image.bytes.toString("base64")}`;
}

export function safeId(ids, id) {
  if (typeof id !== "string") return undefined;
  if (!ids.has(id)) ids.set(id, `fixture-id-${ids.size + 1}`);
  return ids.get(id);
}

function mediaPlacement(path, parent, root, ids) {
  const [family, message, key, part, nested, nestedPart] = path;
  const messageItem = root[family]?.[message];
  if (family === "input" && path.length === 4) {
    if (key === "content" && messageItem?.role === "user") {
      return { placement: "responses-user", message, part };
    }
    if (key === "output" && messageItem?.type === "function_call_output") {
      return {
        placement: "responses-tool-output",
        message,
        part,
        callId: safeId(ids, messageItem.call_id),
      };
    }
  }
  if (family === "messages" && key === "content" && messageItem?.role === "user") {
    if (path.length === 4) return { placement: "messages-user", message, part };
    if (path.length === 6 && nested === "content" && parent.type === "tool_result") {
      return {
        placement: "messages-tool-result",
        message,
        part,
        nestedPart,
        callId: safeId(ids, parent.tool_use_id),
        isError: parent.is_error === true,
      };
    }
  }
  throw new Error("Image appeared outside a recognized native placement.");
}

function base64Bytes(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length % 4 !== 0 ||
    /[^A-Za-z0-9+/=]/.test(value)
  ) {
    return null;
  }
  const bytes = Buffer.from(value, "base64");
  return bytes.toString("base64") === value ? bytes : null;
}

function urlKind(value) {
  if (typeof value !== "string") throw new Error("Invalid image URL.");
  if (value.startsWith("https://")) return "https://<redacted>";
  if (value.startsWith("http://")) return "http://<redacted>";
  if (value.startsWith("file://")) return "file://<redacted>";
  return "<unrecognized URL>";
}

export function captureBody(
  root,
  images,
  ids,
  toolNames,
  models,
  observeUnmatched = () => undefined,
) {
  if (!root || typeof root !== "object" || Array.isArray(root)) throw new Error("Invalid body.");
  const known = new Set([...strings, ...toolNames, ...models]);
  let nodes = 0;
  let inputBytes = 0;
  const media = [];
  const substitutions = [];

  function visit(value, path, owner) {
    if (++nodes > maxNodes || path.length > maxDepth)
      throw new Error("Capture structure exceeded its bound.");
    if (typeof value === "string") {
      inputBytes += Buffer.byteLength(value);
      if (inputBytes > maxBodyBytes) throw new Error("Capture text exceeded its bound.");
      const field = path.at(-1);
      if (idFields.has(field)) return safeId(ids, value);
      if (field === "arguments") return "{}";
      return known.has(value) ? value : "<fixture>";
    }
    if (Array.isArray(value)) {
      return value.map((part, index) => visit(part, [...path, index], owner));
    }
    if (!value || typeof value !== "object") return value;

    const type = value.type;
    if (type !== "image" && type !== "input_image") return scrubObject(value, path, value);

    const location = mediaPlacement(path, owner, root, ids);
    if (type === "input_image" && location.placement.startsWith("responses")) {
      if (!Object.hasOwn(value, "image_url")) {
        if (typeof value.file_id !== "string")
          throw new Error("Responses image has no recognized source.");
        media.push({ ...location, source: "file-id", exactMatch: false });
        return scrubObject(value, path, value);
      }
      const match =
        typeof value.image_url === "string" &&
        /^data:(image\/[a-z0-9.+-]{1,32});base64,/.exec(value.image_url);
      if (!match) {
        media.push({ ...location, source: "url", exactMatch: false });
        return scrubObject(value, path, value, { image_url: urlKind(value.image_url) });
      }
      const captured = redactMedia(
        value.image_url.slice(match[0].length),
        match[1],
        location,
        [...path, "image_url"],
        match[0],
      );
      return scrubObject(value, path, value, { image_url: captured });
    }

    if (type !== "image" || !location.placement.startsWith("messages")) {
      throw new Error("Image discriminator does not match the native protocol.");
    }
    const source = value.source;
    if (source?.type === "url") {
      media.push({ ...location, source: "url", exactMatch: false });
      return scrubObject(value, path, value, {
        source: scrubObject(source, [...path, "source"], source, { url: urlKind(source.url) }),
      });
    }
    if (
      source?.type !== "base64" ||
      typeof source.media_type !== "string" ||
      typeof source.data !== "string"
    ) {
      throw new Error("Messages image has no recognized source.");
    }
    const captured = redactMedia(
      source.data,
      source.media_type,
      location,
      [...path, "source", "data"],
      "",
    );
    return scrubObject(value, path, value, {
      source: scrubObject(source, [...path, "source"], source, {
        data: captured,
        media_type: mimeTypes.has(source.media_type) ? source.media_type : "<unknown MIME>",
      }),
    });
  }

  function scrubObject(value, path, owner, replacements = {}) {
    return Object.fromEntries(
      Object.entries(value).map(([field, item], index) => [
        /^[a-zA-Z_][a-zA-Z0-9_.:-]{0,63}$/.test(field) ? field : `<field-${index}>`,
        Object.hasOwn(replacements, field)
          ? replacements[field]
          : visit(item, [...path, field], owner),
      ]),
    );
  }

  function redactMedia(payload, mime, location, path, prefix) {
    inputBytes += Buffer.byteLength(payload);
    if (inputBytes > maxBodyBytes) throw new Error("Capture media exceeded its bound.");
    const bytes = base64Bytes(payload);
    const fixture = images.find((image) => mime === image.mime && bytes?.equals(image.bytes));
    const variant = !fixture && bytes ? observeUnmatched(bytes) : undefined;
    media.push({
      ...location,
      source: prefix ? "data-url" : "base64",
      mime: mimeTypes.has(mime) ? mime : "<unknown MIME>",
      decodedBytes: bytes?.length ?? null,
      dimensions: bytes ? readImageDimensions(bytes) : null,
      exactMatch: fixture !== undefined,
      ...(variant === undefined ? {} : { variant }),
      ...(fixture === undefined ? {} : { fixture: fixture.name }),
    });
    if (fixture && fixture.bytes.length <= 4096) substitutions.push({ path, fixture, prefix });
    const safePrefix = prefix && !mimeTypes.has(mime) ? "data:<unknown MIME>;base64," : prefix;
    return `${safePrefix}[${bytes ? `${bytes.length} decoded bytes` : "invalid base64"} redacted]`;
  }

  const body = visit(root, [], undefined);
  let fixtureBody;
  if (media.length > 0 && substitutions.length === media.length) {
    fixtureBody = structuredClone(body);
    for (const { path, fixture, prefix } of substitutions) {
      const field = path.at(-1);
      const parent = path.slice(0, -1).reduce((value, key) => value[key], fixtureBody);
      parent[field] = `${prefix}${fixture.bytes.toString("base64")}`;
    }
  }
  return { body, media, ...(fixtureBody === undefined ? {} : { fixtureBody }) };
}

export function canaryMatches(bytes, images) {
  const text = bytes
    .toString("utf8")
    .replace(/\\(?:\/|u00([0-9a-f]{2}))/gi, (escaped, hex) =>
      hex === undefined ? "/" : String.fromCharCode(Number.parseInt(hex, 16)),
    );
  return images.flatMap(({ name, bytes: image, encoded }) => {
    const encodings = [];
    if (bytes.includes(image)) encodings.push("binary");
    if (text.includes(encoded)) encodings.push("base64");
    return encodings.length ? [{ fixture: name, encodings }] : [];
  });
}

const UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;

// Claude encodes an absolute directory into one path segment by replacing every non-alphanumeric character with "-".
function encodedDirectory(directory) {
  return directory.replace(/[^a-zA-Z0-9]/g, "-");
}

function safePath(file, root) {
  const encodedRoot = encodedDirectory(root);
  return file
    .split("/")
    .map((part) => {
      if (/^[a-f0-9]{38,64}$/.test(part)) return "<object>";
      if (/^claude-\d+$/.test(part)) return "claude-<uid>";
      if (/^mcp-.*-blob-/.test(part)) return part.replace(/-blob-[^.]+/, "-blob-<id>");
      if (part.startsWith("rollout-") && part.endsWith(".jsonl")) return "rollout-<id>.jsonl";
      if (part.startsWith(encodedRoot)) return "<cwd>";
      if (part.startsWith("-") && part.includes("-projects-")) return "<cwd>";
      // Native session and event ids can sit anywhere in a file name, so redact before truncating.
      return part
        .replace(UUID, "<id>")
        .replace(/[^a-zA-Z0-9_.<>-]/g, "_")
        .slice(0, 80);
    })
    .join("/");
}

export function watchStorage(root, images, source, record) {
  const observed = new Set();
  const gaps = new Set();
  let pending = Promise.resolve();
  let queued = 0;

  async function scan(path, phase, census = false, depth = 0, budget = { nodes: 0 }) {
    const file = NodePath.relative(root, path);
    if (file.startsWith("..") || ++budget.nodes > 1000 || depth > 16) {
      gaps.add("inventory-bound");
      return;
    }
    try {
      const stat = await NodeFSP.lstat(path);
      if (stat.isSymbolicLink() || (await NodeFSP.realpath(path)) !== path) {
        gaps.add("symlink");
        return;
      }
      if (stat.isDirectory()) {
        for (const child of await NodeFSP.readdir(path))
          await scan(NodePath.join(path, child), phase, census, depth + 1, budget);
        return;
      }
      if (!stat.isFile() || stat.size > maxAuditBytes) {
        gaps.add("unscanned-file");
        return;
      }
      const bytes = await NodeFSP.readFile(path);
      const matches = canaryMatches(bytes, images);
      const sourceReference =
        file !== "work/source.png" &&
        (bytes.includes(source) || bytes.includes(source.replaceAll("/", "\\/")));
      const typedImageFile =
        bytes.subarray(0, 8).equals(pngHeader) || (bytes[0] === 255 && bytes[1] === 216);
      const safe = safePath(file, root);
      const key = JSON.stringify({ safe, matches, sourceReference, typedImageFile });
      if (
        census ||
        (!observed.has(key) && (matches.length > 0 || sourceReference || typedImageFile))
      ) {
        record({
          kind: "storage",
          phase,
          path: safe,
          bytes: bytes.length,
          matches,
          sourceReference,
          typedImageFile,
        });
        observed.add(key);
      }
    } catch (error) {
      if (error.code !== "ENOENT") gaps.add("file-unreadable");
    }
  }

  // Watch notifications can coalesce. Boundary inventories independently sample before and after delivery.
  const watcher = NodeFS.watch(root, { recursive: true }, (event, name) => {
    if (name === null || queued >= 512) {
      gaps.add("watch-notification-gap");
      return;
    }
    queued++;
    pending = pending
      .then(() => scan(NodePath.join(root, name), `watch-${event}`))
      .finally(() => queued--);
  });
  watcher.on("error", () => gaps.add("watch-error"));
  return {
    async snapshot(phase, census = false) {
      await pending;
      await scan(root, phase, census);
    },
    async close() {
      watcher.close();
      await pending;
      record({ kind: "storage-audit", gaps: [...gaps], watchMayCoalesce: true });
    },
  };
}
