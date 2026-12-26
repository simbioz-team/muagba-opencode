import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { previewUpdate, type UpdateState } from "./index.ts";
import { identityReport } from "../diagnostics/index.ts";

const usage =
  "Usage: node src/updates/cli.ts --before FILE --after FILE | --identify --project DIR --package DIR [--profile DIR]";

try {
  const { values } = parseArgs({
    options: {
      before: { type: "string" },
      after: { type: "string" },
      identify: { type: "boolean" },
      project: { type: "string" },
      package: { type: "string" },
      profile: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) console.log(usage);
  else if (values.identify) {
    if (!values.project || !values.package || values.before || values.after)
      throw new Error(usage);
    const report = identityReport(values.project, {
      packageRoot: values.package,
      profile: values.profile,
    });
    console.log(JSON.stringify(report, null, 2));
    if ("status" in report) process.exitCode = 3;
  } else {
    if (
      !values.before ||
      !values.after ||
      values.project ||
      values.package ||
      values.profile
    )
      throw new Error(usage);
    const read = (file: string): UpdateState =>
      JSON.parse(readFileSync(file, "utf8"));
    const report = previewUpdate(read(values.before), read(values.after));
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.readyForOwnerReview ? 0 : 3;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
