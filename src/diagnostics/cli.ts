import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  diagnose,
  identify,
  subsystems,
  type DiagnosticOptions,
  type Subsystem,
} from "./index.ts";

const usage = `Usage: node src/diagnostics/cli.ts --project DIR [--profile DIR] [--identify | --subsystem ${subsystems.join("|")} [--evidence FILE] [--run-checks-in-copy]]`;

async function main() {
  const { values } = parseArgs({
    options: {
      project: { type: "string" },
      subsystem: { type: "string" },
      evidence: { type: "string" },
      identify: { type: "boolean" },
      profile: { type: "string" },
      "run-checks-in-copy": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const subsystem = values.subsystem as Subsystem | undefined;
  if (
    !values.project ||
    (subsystem !== undefined && !subsystems.includes(subsystem))
  )
    throw new Error(usage);
  if (values.identify) {
    if (values.subsystem || values.evidence || values["run-checks-in-copy"])
      throw new Error(usage);
    console.log(
      JSON.stringify(
        identify(values.project, { profile: values.profile }),
        null,
        2,
      ),
    );
    return;
  }
  if (
    values["run-checks-in-copy"] &&
    subsystem !== undefined &&
    subsystem !== "checks"
  )
    throw new Error(
      "--run-checks-in-copy applies only to checks or whole-project diagnosis",
    );
  const evidence: DiagnosticOptions["evidence"] = values.evidence
    ? JSON.parse(readFileSync(values.evidence, "utf8"))
    : undefined;
  if (
    values.evidence &&
    (!evidence ||
      typeof evidence !== "object" ||
      Array.isArray(evidence) ||
      (evidence.permissionCases !== undefined &&
        !Array.isArray(evidence.permissionCases)) ||
      (evidence.models !== undefined && !Array.isArray(evidence.models)) ||
      (evidence.roles !== undefined &&
        (!Array.isArray(evidence.roles) ||
          evidence.roles.some((role) => typeof role !== "string"))) ||
      (evidence.integrations !== undefined &&
        (!evidence.integrations ||
          typeof evidence.integrations !== "object" ||
          Array.isArray(evidence.integrations))))
  )
    throw new Error("Invalid evidence document");
  const report = await diagnose(values.project, {
    subsystem,
    evidence,
    profile: values.profile,
    runChecksInCopy: values["run-checks-in-copy"],
  });
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = {
    ok: 0,
    not_applicable: 0,
    defect: 1,
    denied: 3,
    unavailable: 3,
  }[report.status];
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
