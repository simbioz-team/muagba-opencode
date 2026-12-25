import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { initializeProjectConfiguration, readProjectConfiguration } from "./index.ts"

const root = resolve(process.argv[2] ?? ".")
const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8")
const { version } = JSON.parse(read("../../package.json"))

try {
  const schema = JSON.parse(read("./schemas/config.schema.json"))
  initializeProjectConfiguration(root, version, [{
    path: "config.yaml",
    description: "Общие настройки MUAGBA. Параметры подсистем находятся в одноимённых каталогах.",
    example: "{}",
    schemaVersion: 1,
    defaults: read("./defaults/config.yaml"),
    schema,
  }])
  readProjectConfiguration(root, "config.yaml", version, [1], schema)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
