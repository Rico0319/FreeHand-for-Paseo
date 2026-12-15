// The Paseo 0.21 CLI expects the plugin persistence handle, not a bare native ID.
import { execFileSync } from "node:child_process";
import { freehandHome, listSessions } from "../server/sessions.ts";

const [prefix] = process.argv.slice(2);
const sessions = await listSessions(freehandHome(process.env));
const matches = sessions.filter((item) => item.description.startsWith(prefix || ""));
if (!prefix || matches.length !== 1) {
  console.error("Use npm run import -- <unique FreeHand ID or prefix>");
  for (const item of matches) console.error(item.description, item.cwd, item.title);
  process.exitCode = 1;
} else {
  const { persistence, cwd } = matches[0];
  execFileSync(
    "paseo",
    ["import", "--provider", "freehand", "--cwd", cwd, "plugin:" + JSON.stringify(persistence)],
    { stdio: "inherit" },
  );
}
