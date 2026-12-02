const test = require("node:test");
const assert = require("node:assert/strict");

const schema = require("../protocol/app-server-schema.json");
const version = require("../protocol/app-server-version.json");

test("pins the generated App Server v2 lifecycle subset", () => {
  assert.equal(schema.protocol_version, "app-server-v2");
  assert.equal(schema.source.cli_version, "0.153.3");
  assert.equal(schema.source.canonicalization, "recursive-key-sort-json-v1");
  assert.match(schema.source.canonical_sha256, /^[a-f0-9]{64}$/);
  assert.equal(Object.hasOwn(schema.source, "sha256"), false);
  assert.deepEqual(Object.keys(schema.client_requests), [
    "thread/settings/update",
    "skills/list",
    "plugin/installed",
    "plugin/read",
    "app/installed",
    "config/read",
    "initialize",
    "account/read",
    "account/login/start",
    "thread/start",
    "thread/resume",
    "thread/unsubscribe",
    "thread/name/set",
    "thread/archive",
    "thread/list",
    "model/list",
    "thread/read",
    "thread/turns/list",
    "turn/start",
    "turn/steer",
    "turn/interrupt"
  ]);
  assert.deepEqual(schema.client_requests["account/read"], {
    required: ["id", "method", "params"],
    params_required: [],
    response_required: ["requiresOpenaiAuth"]
  });
  assert.deepEqual(schema.client_requests["account/login/start"], {
    required: ["id", "method", "params"],
    params_required: ["type"],
    response_required: ["type"]
  });
  assert.deepEqual(schema.client_requests["turn/start"].params_required, [
    "input",
    "threadId"
  ]);
  assert.deepEqual(schema.client_requests["thread/read"], {
    required: ["id", "method", "params"],
    params_required: ["threadId"],
    response_required: ["thread"]
  });
  assert.deepEqual(schema.client_requests["thread/turns/list"], {
    required: ["id", "method", "params"],
    params_required: ["threadId"],
    response_required: ["data"]
  });
  assert.deepEqual(schema.client_requests["thread/name/set"], {
    required: ["id", "method", "params"],
    params_required: ["name", "threadId"],
    response_required: []
  });
  assert.deepEqual(schema.client_requests["thread/archive"], {
    required: ["id", "method", "params"],
    params_required: ["threadId"],
    response_required: []
  });
  assert.deepEqual(schema.client_requests["thread/list"], {
    required: ["id", "method", "params"],
    params_required: [],
    response_required: ["data"]
  });
  assert.deepEqual(schema.client_requests["model/list"], {
    required: ["id", "method", "params"],
    params_required: [],
    response_required: ["data"]
  });
  assert.deepEqual(schema.client_requests["turn/steer"].params_required, [
    "expectedTurnId",
    "input",
    "threadId"
  ]);
  assert.deepEqual(schema.client_requests["turn/interrupt"].params_required, [
    "threadId",
    "turnId"
  ]);
  assert.deepEqual(schema.client_notifications.initialized.required, ["method"]);
  assert.deepEqual(schema.server_notifications["turn/started"].params_required, [
    "threadId",
    "turn"
  ]);
  assert.deepEqual(schema.server_notifications.error.params_required, [
    "error",
    "threadId",
    "turnId",
    "willRetry"
  ]);
});

test("pins exact dynamic-tool and turn-start approval methods and decision shapes", () => {
  assert.deepEqual(Object.keys(schema.server_requests), [
    "item/tool/call",
    "item/commandExecution/requestApproval",
    "item/fileChange/requestApproval"
  ]);
  assert.deepEqual(schema.server_requests["item/tool/call"].params_required, [
    "threadId", "turnId", "tool", "arguments", "callId"
  ]);
  assert.deepEqual(
    schema.server_requests["item/commandExecution/requestApproval"].params_required,
    ["itemId", "startedAtMs", "threadId", "turnId"]
  );
  assert.deepEqual(
    schema.server_requests["item/commandExecution/requestApproval"].response_options,
    [
      "accept",
      "acceptForSession",
      "acceptWithExecpolicyAmendment",
      "applyNetworkPolicyAmendment",
      "decline",
      "cancel"
    ]
  );
  assert.deepEqual(
    schema.server_requests["item/fileChange/requestApproval"].response_options,
    ["accept", "acceptForSession", "decline", "cancel"]
  );
});

test("pins runtime package, executable hash, and canonical generated schema hash", () => {
  assert.deepEqual(version, {
    cli_version: "0.153.3",
    sdk_package: "@openai/codex-sdk",
    sdk_version: "0.153.3",
    codex_package: "@openai/codex",
    codex_version: "0.153.3",
    runtime_package: "@openai/codex-win32-x64",
    runtime_package_version: "0.153.3-win32-x64",
    target_triple: "x86_64-pc-windows-msvc",
    executable_sha256: "e5ef3c4b81d2fb861f3731c91a773d45a1973c6a0b480d6449f80bc8fd749e96",
    schema_source: "codex_app_server_protocol.v2.schemas.json",
    schema_source_canonicalization: "recursive-key-sort-json-v1",
    schema_source_canonical_sha256: "34e30a06f1be8f98dccfb6d47e08ef2237fb07a616f2140ccd86071227d6c403",
    probe_shell: false
  });
  assert.equal(
    schema.source.canonicalization,
    version.schema_source_canonicalization
  );
  assert.equal(
    schema.source.canonical_sha256,
    version.schema_source_canonical_sha256
  );
});
