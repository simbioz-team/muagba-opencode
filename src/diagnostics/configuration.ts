import { readFileSync } from "node:fs";
import { readProjectConfiguration } from "../configuration/index.ts";

// T-2609 ships only config.yaml v1. Other schemas belong to their subsystems.
export const generalConfigurationFile = "config.yaml";

export function readGeneralConfiguration(root: string, version: string) {
  const schema = JSON.parse(
    readFileSync(
      new URL("../configuration/schemas/config.schema.json", import.meta.url),
      "utf8",
    ),
  );
  return readProjectConfiguration(
    root,
    generalConfigurationFile,
    version,
    [1],
    schema,
  );
}
