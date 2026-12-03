// Synthetic regression tests for the ordinary browser observation contract.
// These tests use canary-shaped values only; they never print them.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const harvest = require("../interface-service/utils/browser-harvest.js");

const PASSWORD_CANARY = "synthetic-password-canary-never-return-this";
const INPUT_CANARY = "synthetic-input-canary-never-return-this";

function fakeElement(tagName, attrs = {}, extra = {}) {
  return {
    tagName,
    ...extra,
    getAttribute(name) {
      return attrs[name] || "";
    },
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name);
    },
  };
}

test("browser harvest reports field metadata without field contents", () => {
  global.document = { activeElement: null };
  const password = fakeElement("INPUT", { type: "password", name: "password" }, {
    value: PASSWORD_CANARY,
    checked: false,
    disabled: false,
  });
  const input = fakeElement("INPUT", { type: "text", name: "connection_code" }, {
    value: INPUT_CANARY,
    checked: false,
    disabled: false,
  });

  const passwordState = harvest.getInputState(password);
  const inputState = harvest.getInputState(input);
  assert.match(passwordState, /type=password/);
  assert.match(passwordState, /filled/);
  assert.match(inputState, /type=text/);
  assert.match(inputState, /filled/);
  assert.doesNotMatch(passwordState, /synthetic-password-canary/);
  assert.doesNotMatch(inputState, /synthetic-input-canary/);
  assert.doesNotMatch(passwordState, /value=/);
  assert.doesNotMatch(inputState, /value=/);
});

test("labels identify controls without reading editable content", () => {
  const label = { innerText: "Editable code" };
  const input = fakeElement("INPUT", { name: "editable" }, { labels: [label] });
  const editor = fakeElement("DIV", { contenteditable: "true", name: "editor" }, {
    isContentEditable: true,
    innerText: INPUT_CANARY,
  });
  const link = fakeElement("A", {}, { innerText: "Synthetic credentials" });

  assert.equal(harvest.getLabel(input), "Editable code");
  assert.equal(harvest.getLabel(editor), "editor");
  assert.equal(harvest.getLabel(link), "Synthetic credentials");
  assert.doesNotMatch(harvest.getLabel(editor), /synthetic-input-canary/);
  assert.equal(harvest.isSensitiveElement(editor), true);
  assert.equal(harvest.safeLabel("Stored password"), "(sensitive control)");
});

test("ordinary control labels remain usable while sensitive metadata is redacted", () => {
  const action = fakeElement("BUTTON", { "aria-label": "Open password manager" }, {
    innerText: "Open password manager",
  });
  const marked = fakeElement("INPUT", {
    type: "text",
    "data-sensitive": "",
    placeholder: "synthetic-metadata-canary",
  });

  assert.equal(harvest.getLabel(action), "Open password manager");
  assert.doesNotMatch(harvest.getLabel(marked), /synthetic-metadata-canary/);
  assert.match(harvest.getLabel(marked), /redacted sensitive text/);
});

test("empty sensitive markers are protected by presence", () => {
  const marked = fakeElement("P", { "data-sensitive": "" });
  const secretMarked = fakeElement("P", { "data-secret": "" });
  assert.equal(harvest.isSensitiveElement(marked), true);
  assert.equal(harvest.isSensitiveElement(secretMarked), true);
});

test("typing and text extraction do not contain the old readback paths", () => {
  const browserAgent = fs.readFileSync(
    path.join(__dirname, "../extensions/browser-agent.ts"),
    "utf8",
  );
  assert.doesNotMatch(browserAgent, /finalValue/);
  assert.doesNotMatch(browserAgent, /el\.value\?\.slice/);
  assert.match(browserAgent, /safeText\(el\)/);
  assert.match(browserAgent, /typed into .*selected field/);

  const cdpFill = fs.readFileSync(
    path.join(__dirname, "../interface-service/utils/cdp-fill.js"),
    "utf8",
  );
  assert.match(cdpFill, /page\.targetId \|\| page\.id/);
});
