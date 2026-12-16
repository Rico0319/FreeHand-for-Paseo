import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const marker = "<!-- freehand-for-paseo:compatibility -->";

// This runs on a separate runner. Do not copy tool output or artifacts from
// the jobs that executed upstream code into an issue with a write token.
function findIssue(endpoint, api) {
  const issues = api(`${endpoint}?state=open&creator=github-actions%5Bbot%5D&per_page=100`);
  return issues.find(
    (item) =>
      !item.pull_request &&
      item.user.login === "github-actions[bot]" &&
      item.body?.startsWith(marker),
  );
}

export function report(env, api) {
  const repo = env.GITHUB_REPOSITORY;
  const run = `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${env.GITHUB_RUN_ID}`;
  const endpoint = `repos/${repo}/issues`;
  const issue = findIssue(endpoint, api);

  if (env.COMPAT_RESULT === "success") {
    if (!issue) return;
    api(`${endpoint}/${issue.number}`, "PATCH", {
      state: "closed",
      state_reason: "completed",
      body: `${issue.body}\n\nAll combinations passed in [run ${env.GITHUB_RUN_ID}](${run}).`,
    });
    return;
  }

  // "skipped" here means version resolution failed. An unchanged schedule
  // skips the report job entirely.
  const { minimum, latest, stable, main } = JSON.parse(env.VERSIONS);
  const targets =
    env.COMPAT_RESULT === "failure" && main
      ? `Paseo ${minimum} and ${latest} with FreeHand PyPI ${stable} and [main at ${main.slice(0, 10)}](https://github.com/microsoft/FreeHand/commit/${main}).`
      : "Upstream version discovery failed before the test matrix could start.";
  const body = [
    marker,
    `@${env.GITHUB_REPOSITORY_OWNER} please check the [failed workflow](${run}) for ${env.GITHUB_SHA}.`,
    targets,
    "Check dependency installation and the failed test logs before diagnosing a compatibility regression. The next successful full run on main will close this issue.",
  ].join("\n\n");
  if (issue) {
    api(`${endpoint}/${issue.number}`, "PATCH", { body });
  } else {
    api(endpoint, "POST", { title: "FreeHand and Paseo compatibility check failed", body });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const api = (endpoint, method, body) => {
    const args = method
      ? [endpoint, "--method", method, "--input", "-"]
      : [endpoint, "--paginate", "--slurp"];
    const result = execFileSync("gh", ["api", ...args], {
      input: body && JSON.stringify(body),
      encoding: "utf8",
    });
    if (!method) return JSON.parse(result).flat();
    console.log(JSON.parse(result).html_url);
  };
  if (process.argv[2] === "--pending") {
    console.log(Boolean(findIssue(`repos/${process.env.GITHUB_REPOSITORY}/issues`, api)));
  } else {
    report(process.env, api);
  }
}
