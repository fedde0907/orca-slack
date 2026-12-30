import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from 'dotenv'

/** Loads .env from the repo root, so the MCP server finds it whatever folder Orca starts it in. */
export function loadDotEnv(): string {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const path = process.env.CONNECTOR_ENV_FILE || join(root, '.env')
  config({ path, quiet: true })
  return path
}
