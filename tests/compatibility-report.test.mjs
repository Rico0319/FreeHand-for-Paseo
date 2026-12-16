import { test } from "node:test";
import assert from "node:assert/strict";
import { report } from "../.github/compatibility-report.mjs";

function setup() {
  const env = {
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_REPOSITORY: "owner/project",
    GITHUB_REPOSITORY_OWNER: "owner",
    GITHUB_RUN_ID: "100",
    GITHUB_SHA: "a".repeat(40),
    VERSIONS: JSON.stringify({
      minimum: "0.21.3",
      latest: "0.21.5",
      stable: "0.1.5",
      main: "b".repeat(40),
    }),
  };
  const writes = [];
  const check = (result, issues = []) =>
    report({ ...env, COMPAT_RESULT: result }, (url, method, body) => {
      if (!method) return issues;
      writes.push({ url, method, body });
    });
  return { check, env, writes };
}

test("report one failure, refresh the same issue, then close it after recovery", () => {
  const { check, env, writes } = setup();
  check("success");
  assert.equal(writes.length, 0);
  check("failure");
  const first = writes[0];
  assert.equal(first.method, "POST");
  assert.match(first.body.body, /@owner/);
  assert.match(first.body.body, /0\.21\.5/);
  assert.match(first.body.body, /bbbbbbbbbb/);
  const issue = { ...first.body, user: { login: "github-actions[bot]" }, number: 21 };
  env.GITHUB_RUN_ID = "101";
  check("failure", [issue]);
  assert.equal(writes[1].method, "PATCH");
  assert.equal(writes[1].url, "repos/owner/project/issues/21");
  assert.match(writes[1].body.body, /runs\/101/);
  check("success", [issue]);
  assert.equal(writes[2].body.state, "closed");
  assert.equal(writes[2].url, writes[1].url);
});

test("discovery failure is reported and other people's issues and PRs are untouched", () => {
  const { check, env, writes } = setup();
  env.VERSIONS = "{}";
  check("skipped");
  assert.match(writes[0].body.body, /discovery failed/);
  const body = writes[0].body.body;
  const other = [
    { body, user: { login: "someone" } },
    { body: "unrelated", user: { login: "github-actions[bot]" } },
    { body, user: { login: "github-actions[bot]" }, pull_request: {} },
  ];
  check("success", other);
  assert.equal(writes.length, 1);
  check("skipped", other);
  assert.equal(writes[1].method, "POST");
});
