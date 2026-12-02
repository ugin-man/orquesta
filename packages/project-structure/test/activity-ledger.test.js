"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  ProjectActivityConflictError,
  appendProjectActivity,
  readProjectActivities,
} = require("../src/activity-ledger");

function activity(id = "decision:rendering:1") {
  return {
    id,
    kind: "decision",
    title: "Use the 3D rendering path",
    author: { agent_id: "luca", display_name: "Luca" },
    source: { conversation_ref: "expert/rendering", message_ref: "msg-42" },
    evidence_refs: ["trials/2d/result.md", "trials/3d/result.md"],
    causal_links: [{ relationship: "supersedes", activity_id: "trial:rendering:2d" }],
    plan_status: "accepted",
  };
}

test("project activity survives retry, concurrent replay, and a fresh reader", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orquesta-activity-"));
  try {
    const entry = activity();
    const recorded = appendProjectActivity(root, entry);
    assert.ok(Date.parse(recorded.created_at));
    assert.deepEqual(appendProjectActivity(root, { ...entry, source: { ...entry.source } }), recorded);

    const modulePath = path.resolve(__dirname, "../src/activity-ledger");
    const script = `require(${JSON.stringify(modulePath)}).appendProjectActivity(process.argv[1], JSON.parse(process.argv[2]))`;
    const writers = Array.from({ length: 4 }, () => childProcess.spawn(process.execPath, ["-e", script, root, JSON.stringify(entry)]));
    await Promise.all(writers.map((writer) => new Promise((resolve, reject) => {
      writer.on("error", reject);
      writer.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`writer exited ${code}`)));
    })));
    delete require.cache[require.resolve("../src/activity-ledger")];
    const restarted = require("../src/activity-ledger");
    assert.deepEqual(restarted.readProjectActivities(root), [recorded]);
    assert.equal(fs.readdirSync(path.join(root, ".orquesta", "activity")).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("conflicting reuse of an activity id is reported and evidence cannot escape the project", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orquesta-activity-"));
  appendProjectActivity(root, activity());
  assert.throws(
    () => appendProjectActivity(root, { ...activity(), title: "A different decision" }),
    (error) => error instanceof ProjectActivityConflictError && error.code === "PROJECT_ACTIVITY_ID_CONFLICT",
  );
  assert.throws(
    () => appendProjectActivity(root, { ...activity("bad-path"), evidence_refs: ["../outside.md"] }),
    /must not escape/u,
  );
  assert.equal(readProjectActivities(root).length, 1);
  fs.rmSync(root, { recursive: true, force: true });
});
