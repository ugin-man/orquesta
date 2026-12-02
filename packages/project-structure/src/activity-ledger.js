"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/u;

class ProjectActivityConflictError extends Error {
  constructor(id) {
    super(`Project activity id is already used by different content: ${id}`);
    this.name = "ProjectActivityConflictError";
    this.code = "PROJECT_ACTIVITY_ID_CONFLICT";
    this.activityId = id;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function canonicalize(value, location = "entry") {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((item, index) => canonicalize(item, `${location}[${index}]`));
  if (!isPlainObject(value)) throw new TypeError(`${location} must contain only JSON values`);
  return Object.fromEntries(Object.keys(value).sort().map((key) => {
    if (value[key] === undefined) throw new TypeError(`${location}.${key} must not be undefined`);
    return [key, canonicalize(value[key], `${location}.${key}`)];
  }));
}

function assertRelativeReference(reference, location) {
  if (typeof reference !== "string" || reference.length === 0) {
    throw new TypeError(`${location} must be a non-empty project-relative path`);
  }
  if (reference.includes("\\") || reference.includes("\0") || path.win32.parse(reference).root || reference === ".") {
    throw new TypeError(`${location} must use a portable project-relative path`);
  }
  const normalized = path.posix.normalize(reference);
  if (normalized !== reference || normalized === ".." || normalized.startsWith("../")) {
    throw new TypeError(`${location} must not escape or ambiguously address the project`);
  }
}

function validateEntry(entry) {
  if (!isPlainObject(entry)) throw new TypeError("entry must be an object");
  if (typeof entry.id !== "string" || !ID_PATTERN.test(entry.id)) {
    throw new TypeError("entry.id must be a stable, portable activity id");
  }
  for (const field of ["kind", "title"]) {
    if (typeof entry[field] !== "string" || entry[field].trim().length === 0) {
      throw new TypeError(`entry.${field} must be a non-empty string`);
    }
  }
  if (!(entry.author || entry.agent)) {
    throw new TypeError("entry must include author or agent attribution");
  }
  const source = entry.source || entry.source_ref;
  if (!isPlainObject(source)
    || ![source.conversation_ref, source.message_ref].some((ref) => typeof ref === "string" && ref.trim())) {
    throw new TypeError("entry source must include a conversation_ref or message_ref");
  }
  if (entry.evidence_refs !== undefined) {
    if (!Array.isArray(entry.evidence_refs)) throw new TypeError("entry.evidence_refs must be an array");
    entry.evidence_refs.forEach((reference, index) => assertRelativeReference(reference, `entry.evidence_refs[${index}]`));
  }
  if (entry.causal_links !== undefined && !Array.isArray(entry.causal_links)) {
    throw new TypeError("entry.causal_links must be an array");
  }
  if (Array.isArray(entry.causal_links)) {
    entry.causal_links.forEach((link, index) => {
      if (!isPlainObject(link) || typeof link.activity_id !== "string" || !ID_PATTERN.test(link.activity_id)
        || typeof link.relationship !== "string" || link.relationship.length === 0) {
        throw new TypeError(`entry.causal_links[${index}] must identify an activity and relationship`);
      }
    });
  }
  if (entry.plan_status !== undefined && typeof entry.plan_status !== "string") {
    throw new TypeError("entry.plan_status must be a string");
  }
}

function serializedEntry(entry) {
  validateEntry(entry);
  return `${JSON.stringify(canonicalize(entry), null, 2)}\n`;
}

function filenameForId(id) {
  return `${crypto.createHash("sha256").update(id, "utf8").digest("hex")}.json`;
}

function syncDirectory(directory) {
  // Windows cannot flush directory handles through Node. The file contents
  // were already flushed before the atomic hard link made the record visible.
  if (process.platform === "win32") return;
  let descriptor;
  try {
    descriptor = fs.openSync(directory, "r");
    fs.fsyncSync(descriptor);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function activityDirectory(projectRoot, create) {
  if (typeof projectRoot !== "string" || projectRoot.length === 0) {
    throw new TypeError("projectRoot must be a non-empty path");
  }
  let directory = fs.realpathSync(projectRoot);
  for (const segment of [".orquesta", "activity"]) {
    directory = path.join(directory, segment);
    if (create) {
      try { fs.mkdirSync(directory); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    if (!fs.lstatSync(directory).isDirectory()) throw new Error("Invalid activity storage directory");
  }
  return directory;
}

function readRecord(file) {
  if (!fs.lstatSync(file).isFile()) throw new Error("Invalid activity record file");
  return fs.readFileSync(file, "utf8");
}

function appendProjectActivity(projectRoot, entry) {
  validateEntry(entry);
  const record = { created_at: new Date().toISOString(), ...entry };
  const content = serializedEntry(record);
  const directory = activityDirectory(projectRoot, true);
  const destination = path.join(directory, filenameForId(entry.id));
  const temporary = path.join(directory, `.pending-${process.pid}-${crypto.randomUUID()}`);
  let installed = false;

  try {
    const descriptor = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(descriptor, content, "utf8");
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    try {
      fs.linkSync(temporary, destination);
      installed = true;
      syncDirectory(directory);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  } finally {
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }

  if (!installed) {
    const existing = JSON.parse(readRecord(destination));
    const replay = existing.created_at === undefined ? entry : { created_at: existing.created_at, ...entry };
    if (serializedEntry(existing) !== serializedEntry(replay)) throw new ProjectActivityConflictError(entry.id);
    return existing;
  }
  return canonicalize(record);
}

function readProjectActivities(projectRoot) {
  let directory, names;
  try {
    directory = activityDirectory(projectRoot, false);
    names = fs.readdirSync(directory).filter((name) => /^[a-f0-9]{64}\.json$/u.test(name)).sort();
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return names.map((name) => {
    const entry = JSON.parse(readRecord(path.join(directory, name)));
    validateEntry(entry);
    if (name !== filenameForId(entry.id)) throw new Error(`Activity filename does not match its id: ${name}`);
    return canonicalize(entry);
  }).sort((left, right) => String(left.created_at || "").localeCompare(String(right.created_at || ""))
    || left.id.localeCompare(right.id));
}

module.exports = {
  ProjectActivityConflictError,
  appendProjectActivity,
  readProjectActivities,
};
