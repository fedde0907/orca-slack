#!/usr/bin/env node
import { App, SocketModeReceiver } from '@slack/bolt'
import { combinedWhitelist } from './allow.js'
import { isInBotHome } from './bot-homes.js'
import { dashboardUrl, loadConfig, whitelistProblem, whitelistSize } from './config.js'
import { startDashboard } from './dashboard.js'
import { EventLog } from './events.js'
import { ReplyGate } from './gate.js'
import { loadDotEnv } from './env.js'
import { redactingLogger, redactSecrets, secretsFrom } from './log.js'
import { loadDashboardKey } from './private-files.js'
import { downloadSlackFiles } from './files.js'
import { handleSlackEvent, type SlackMessageEvent, type Source } from './handler.js'
import { OrcaClient } from './orca.js'
import { slackApiFrom } from './slack-api.js'
import { ThinkingTimeouts } from './status.js'
import { Store } from './store.js'

let secrets: string[] = []

async function main(): Promise<void> {
  loadDotEnv()
  secrets = secretsFrom(process.env)
  const config = loadConfig()
  const store = new Store(config.dbPath)
  const whitelistError = whitelistProblem(config.allowed, store.listWhitelist().length, config.dashboardPort)
  if (whitelistError) {
    throw new Error(whitelistError)
  }
  const events = new EventLog(undefined, (text) => redactSecrets(text, secrets))
  const gate = new ReplyGate(config.decision, store)
  const logger = redactingLogger(secrets)
  // Otherwise a network error carries the whole request, token included.
  const clientOptions = { attachOriginalToWebAPIRequestError: false }
  const app = new App({
    token: config.slackBotToken,
    logger,
    clientOptions,
    receiver: new SocketModeReceiver({
      appToken: config.slackAppToken,
      logger,
      installerOptions: { clientOptions: { ...clientOptions } },
      // Bolt acks first and drops the event when the connection is closing. It is here, so pass it on; if Slack sends it again, the store knows it.
      processEventErrorHandler: async ({ error, event: { body } }) => {
        log('could not confirm an event to Slack', error)
        if (body.event?.type === 'app_mention' || body.event?.type === 'message') {
          dispatch(body.event, body.event.type)
        }
        return false
      }
    })
  })
  const slack = slackApiFrom(app.client)
  const orca = new OrcaClient(config.orcaCli, config.orcaBotName, undefined, undefined, config.orcaFrom)
  const log = (message: string, error?: unknown) =>
    console.error(redactSecrets(`[orca-slack] ${message} ${error instanceof Error ? error.message : (error ?? '')}`.trimEnd(), secrets))

  if (await isInBotHome(config.downloadDir, config.botRoots)) {
    log("DOWNLOAD_DIR is in a bot's home folder, so attachments are not saved; set it to a folder outside")
  }

  const auth = await app.client.auth.test()
  const botUserId = auth.user_id
  const botId = auth.bot_id
  // The app id lets the self check also catch posts that carry only app_id; without the scope it stays unknown.
  const appId = botId
    ? await app.client.bots
        .info({ bot: botId })
        .then((res) => res.bot?.app_id)
        .catch(() => undefined)
    : undefined
  const statusTimer = new ThinkingTimeouts(slack, config.thinkingTimeoutMs)

  const deps = {
    store,
    slack,
    orca,
    downloadFiles: (files: SlackMessageEvent['files'], where: { channelId: string; ts: string }) =>
      downloadSlackFiles(files, {
        token: config.slackBotToken,
        downloadDir: config.downloadDir,
        botRoots: config.botRoots,
        maxBytes: config.maxDownloadBytes,
        ...where
      }),
    allowed: combinedWhitelist(config.allowed, store),
    self: { userId: botUserId, botId, appId },
    language: config.language,
    thinkingStatus: config.thinkingStatus,
    statusTimer,
    log,
    decision: { gate, botName: config.orcaBotName },
    events
  }

  // Bolt acks before the handler finishes; the Orca send runs after the ack.
  const dispatch = (event: SlackMessageEvent, source: Source) => {
    void handleSlackEvent(deps, event, source).catch((error) => log('handler crashed', error))
  }

  app.event('app_mention', async ({ event }) => {
    dispatch(event as unknown as SlackMessageEvent, 'app_mention')
  })
  app.event('message', async ({ event }) => {
    dispatch(event as unknown as SlackMessageEvent, 'message')
  })

  await app.start()
  console.log(
    `[orca-slack] connected as ${auth.user ?? botUserId} (${botUserId}, ${botId ?? 'no bot id'}); relaying to bot:${config.orcaBotName} with ${config.orcaCli} --from ${config.orcaFrom}; reply gate: ${gate.describe()}`
  )

  const dashboard =
    config.dashboardPort > 0
      ? await startDashboard(
          {
            store,
            events,
            envWhitelist: config.allowed,
            self: deps.self,
            bot: {
              name: auth.user ?? null,
              teamName: auth.team ?? null,
              teamUrl: auth.url ?? null,
              orcaBotName: config.orcaBotName
            },
            gate,
            key: loadDashboardKey(config.dbPath),
            language: config.language,
            slack,
            log
          },
          config.dashboardPort
        ).catch((error) => {
          log(`dashboard could not listen on 127.0.0.1:${config.dashboardPort}; the connector keeps running without it`, error)
          return null
        })
      : null
  if (dashboard) {
    console.log(`[orca-slack] dashboard: ${dashboardUrl(config.dashboardPort)} (npm run dashboard prints the link that opens it)`)
  } else if (config.dashboardPort === 0) {
    console.log('[orca-slack] dashboard: off (DASHBOARD_PORT=0)')
  }
  if (store.listWhitelist().length === 0 && whitelistSize(config.allowed) === 0) {
    if (!dashboard) {
      log('nobody can reach the bot and the dashboard is not running; set ALLOWED_SLACK_*_IDS or free DASHBOARD_PORT')
      await stopAll(1)
    }
    log(`nobody can reach the bot yet; run npm run dashboard, open the link and add people under Who can ask`)
  }

  async function stopAll(code: number): Promise<never> {
    statusTimer.dispose()
    dashboard?.close()
    await app.stop().catch(() => undefined)
    store.close()
    process.exit(code)
  }
  const stop = () => stopAll(0)
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

/** Only the message: an error object printed whole could show the request it came from. */
function die(error: unknown): never {
  console.error(redactSecrets(`[orca-slack] stopped: ${error instanceof Error ? error.message : String(error)}`, secrets))
  process.exit(1)
}

process.on('unhandledRejection', die)
process.on('uncaughtException', die)
main().catch(die)
