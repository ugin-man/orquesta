"use strict";

const { lstat, opendir, realpath } = require("node:fs/promises");
const path = require("node:path");
const { setImmediate: yieldToEventLoop } = require("node:timers/promises");

// Match the generated-directory exclusions used by project setup.
const ignoredDirectories = new Set([
  ".git", ".orquesta", ".cache", ".next", ".turbo", "coverage", "dist", "dist-electron",
  "node_modules", "out", "output", "release", "target",
]);
const isGeneratedDirectoryName = name => ignoredDirectories.has(name.toLowerCase());
const defaultMaxEntries = 50_000;

function comparablePath(value) {
  if (process.platform !== "win32") return value;
  // realpath can return a Windows device prefix for the same filesystem path.
  return value.replace(/^\\\\\?\\UNC\\/iu, "\\\\").replace(/^\\\\\?\\/u, "").toLowerCase();
}

function isGone(error) {
  return error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP";
}

async function assertWorkspaceRoot(root, signal) {
  const volume = path.parse(root).root;
  const segments = root.slice(volume.length).split(path.sep).filter(Boolean);
  let current = volume;
  for (const segment of ["", ...segments]) {
    signal?.throwIfAborted();
    current = path.join(current, segment);
    const info = await lstat(current);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new TypeError("workspaceRoot must be a directory without symbolic link components");
    }
  }
}

async function openDirectory(absolutePath) {
  const before = await lstat(absolutePath, { bigint: true });
  if (before.isSymbolicLink() || !before.isDirectory()) return null;
  if (comparablePath(await realpath(absolutePath)) !== comparablePath(absolutePath)) return null;

  // Detect ordinary path replacements before reading any entries from the handle.
  const directory = await opendir(absolutePath, { bufferSize: 64 });
  let unchanged = false;
  try {
    const after = await lstat(absolutePath, { bigint: true });
    unchanged = after.isDirectory() && !after.isSymbolicLink()
      && before.dev === after.dev && before.ino === after.ino;
    return unchanged ? directory : null;
  } finally {
    if (!unchanged) await directory.close();
  }
}

/**
 * List on-disk regular files and directories in a native absolute workspace root.
 * The returned paths are workspace-relative, with "/" between path components.
 * Entries are in filesystem traversal order. Each call reads the filesystem anew.
 * The scan is a metadata view of a live tree, so entries may change during a scan.
 * maxEntries counts files and directories together; truncated is true if a further
 * eligible entry was found. An AbortSignal rejects the scan without returning partial data.
 * Missing descendants are skipped. An unreadable descendant marks the inventory as partial.
 *
 * @param {{workspaceRoot: string, maxEntries?: number, signal?: AbortSignal}} options
 * @returns {Promise<{files: Array<{path: string, kind: "file" | "directory"}>, truncated: boolean, incomplete: boolean}>}
 */
async function scanProjectFileInventory({ workspaceRoot, maxEntries = defaultMaxEntries, signal } = {}) {
  if (typeof workspaceRoot !== "string" || !path.isAbsolute(workspaceRoot)) {
    throw new TypeError("workspaceRoot must be an absolute path");
  }
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError("maxEntries must be a positive safe integer");
  }
  const root = path.resolve(workspaceRoot);
  await assertWorkspaceRoot(root, signal);

  const files = [];
  const directories = [{ absolutePath: root, reference: "" }];
  let inspected = 0;
  let incomplete = false;
  for (let index = 0; index < directories.length; index += 1) {
    signal?.throwIfAborted();
    const { absolutePath, reference } = directories[index];
    let directory;
    try {
      directory = await openDirectory(absolutePath);
    } catch (error) {
      if (index > 0 && isGone(error)) continue;
      if (index > 0 && (error.code === 'EACCES' || error.code === 'EPERM')) { incomplete = true; continue; }
      throw error;
    }
    if (!directory) {
      if (index === 0) throw new Error("workspaceRoot changed before the scan could open it");
      continue;
    }

    try {
      for (;;) {
        signal?.throwIfAborted();
        const entry = await directory.read();
        signal?.throwIfAborted();
        if (!entry) break;
        inspected += 1;
        if (inspected % 128 === 0) {
          await yieldToEventLoop();
          signal?.throwIfAborted();
        }
        const name = entry.name;
        const lowerName = name.toLowerCase();
        if (lowerName === ".git" || entry.isSymbolicLink()) continue;

        const isDirectory = entry.isDirectory();
        if (isDirectory ? isGeneratedDirectoryName(name) : !entry.isFile()) continue;

        if (files.length === maxEntries) return { files, truncated: true, incomplete };
        const entryPath = reference ? `${reference}/${name}` : name;
        files.push({ path: entryPath, kind: isDirectory ? "directory" : "file" });
        if (isDirectory) directories.push({ absolutePath: path.join(absolutePath, name), reference: entryPath });
      }
    } finally {
      await directory.close();
    }
  }

  signal?.throwIfAborted();
  return { files, truncated: false, incomplete };
}

function testFileEvidence(files, exampleLimit = 8) {
  const examples = [];
  let count = 0;
  for (const file of files) {
    if (file.kind !== "file") continue;
    const ref = file.path.replace(/\\/gu, "/");
    if (/(?:^|\/)(?:__snapshots__|__fixtures__|fixtures)(?:\/|$)/iu.test(ref)) continue;
    const namedTest = /(?:\.(?:spec|test)\.[^/]+|_test\.(?:go|py|rb|dart)|(?:Test|Tests|Spec)\.(?:java|kt|cs|swift))$/u.test(ref)
      || /(?:^|\/)test_[^/]+\.py$/u.test(ref);
    const inTestDirectory = /(?:^|\/)(?:__tests__|tests?)(?:\/|$)/iu.test(ref)
      && /\.(?:[cm]?[jt]sx?|py|go|rs|rb|cs|java|kt|swift|dart|php|c|cpp|ps1|sh)$/iu.test(ref);
    if (namedTest || inTestDirectory) {
      count += 1;
      if (examples.length < exampleLimit) examples.push(file.path);
    }
  }
  return { count, evidenceRefs: examples };
}

module.exports = { isGeneratedDirectoryName, scanProjectFileInventory, testFileEvidence };
