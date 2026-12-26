import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ledger } from "./bridge.ts";

const [, , usage, localSettings] = process.argv;
const request = JSON.parse(readFileSync(0, "utf8"));
if (!lstatSync(join(localSettings, "usage.yaml")).isFile())
  throw new Error("Expected local usage.yaml");

process.stdout.write(
  await ledger({ usage, localSettings }, request, { strictConfig: true }),
);
