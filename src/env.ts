import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from 'dotenv'
import { expandPath } from './config.js'

/** The .env in the repo root, so the MCP server finds it whatever folder Orca starts it in. */
export function envFilePath(): string {
  return expandPath(process.env.CONNECTOR_ENV_FILE || join(dirname(fileURLToPath(import.meta.url)), '..', '.env'))
}

/** Loads it and returns the path that was really read, which the file tools then protect. */
export function loadDotEnv(): string {
  const path = envFilePath()
  config({ path, quiet: true })
  return path
}
