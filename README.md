# orca-slack

Talk to your own [Orca](https://orca.dev) bot from Slack. Mention it in a channel or send it a DM; the message goes to the bot in the Orca app on your computer, and the bot answers in the same thread.

![Demo with made-up data: a person mentions the bot in a chat thread, the bot shows "Thinking...", answers in the thread, and the local dashboard lists the event](docs/demo.gif)

*The demo uses made-up people, messages and a stand-in for Slack and Orca. Waiting times are shortened.*

- **Connector** (`dist/index.js`): listens to Slack over Socket Mode and passes messages to one Orca bot through Orca's CLI. One Slack thread is one Orca chat.
- **MCP server** (`dist/mcp.js`): gives that bot 18 Slack tools, such as replying, reading a thread and uploading a file.
- **Dashboard**: a page on `127.0.0.1` that shows what happened and who may talk to the bot.

**Unofficial.** This project is not made, sponsored or endorsed by Orca or Slack. Orca and Slack are trademarks of their owners. Orca also has [its own Slack connector](https://orca.dev/docs/bots/connectors), which goes through Orca Cloud; look at that first. This one runs only on your computer, with a Slack app you own.

## Requirements

- Node.js 22.13 or newer
- The [Orca desktop app](https://orca.dev/download), running, with at least one [bot](https://orca.dev/docs/bots) and its CLI turned on
- A Slack workspace where you may install an app
- macOS or Linux

What was checked: Linux with Node 22.13.0, 24 and 26, against a stand-in for Slack and for Orca's CLI. **Not checked:** this version against a real Slack workspace or a real Orca bot, macOS, and Windows (there is no service installer for Windows). The Orca commands were compared with CLI 1.4.324.

## Setup

### 1. Create the Slack app

1. Open <https://api.slack.com/apps> > **Create New App** > **From a manifest**, pick the workspace and paste [`manifests/minimal.json`](manifests/minimal.json). For every tool, paste [`manifests/all-tools.json`](manifests/all-tools.json) instead.
2. **Basic Information** > **App-Level Tokens** > generate one with the `connections:write` scope. It starts with `xapp-`.
3. **Install App** > install it and copy the **Bot User OAuth Token**. It starts with `xoxb-`.
4. In Slack, invite the bot to each channel you want it in: `/invite @orca-bot`.

If you change scopes later, reinstall the app.

### 2. Turn on Orca's CLI

In Orca, open **Settings > General > Orca CLI** and register it ([official guide](https://orca.dev/docs/cli/overview)). The command is `orca` on macOS and `orca-ide` on Linux.

```sh
orca-ide --version
orca-ide bot list
```

Note the name of the bot that should answer. If you have none, create one in the Orca app.

### 3. Install and configure

```sh
git clone https://github.com/fedde0907/orca-slack.git
cd orca-slack
npm ci
npm run build
cp .env.example .env
chmod 600 .env
```

Put the folder somewhere it can stay, in a path without spaces. Fill in `.env`:

```sh
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...
ORCA_BOT_NAME=my-bot
ALLOWED_SLACK_USER_IDS=U0EXAMPLE
```

Your member ID is in Slack under your profile > **⋮** > **Copy member ID**. Nobody outside these lists gets through, and empty lists let nobody in.

### 4. Give the bot the Slack tools

Without them the bot gets messages but cannot answer. Run this in the `orca-slack` folder (on macOS, `orca` instead of `orca-ide`):

```sh
orca-ide bot tools add "$(command -v node) $PWD/dist/mcp.js" --name slack --bot my-bot
```

### 5. Start it

```sh
npm start
```

It prints `connected as ...` once Slack accepts the tokens. (Node 22 also prints a warning that SQLite is experimental; that is expected.) Mention the bot in a channel it is in.

To keep it running in the background and start it at login (launchd on macOS, `systemd --user` on Linux):

```sh
# stop npm start with Ctrl+C first
node dist/service.js install --print   # only show the file it would write
npm run service:install
npm run service:status
npm run service:uninstall
```

## Usage

- **Mention the bot** in a channel, or **send it a DM**. A new thread opens a new Orca chat, titled `Slack message` and a random code.
- **Reply in that thread** without a mention and it goes to the same chat.
- While the bot works, the thread shows *Thinking...*. It goes away when the bot answers with `slack_reply`, or after three minutes. Slack does not promise to show this status in channels.
- **Attach files** and the bot gets them as local paths.
- **Tell the bot to leave** and it can stop following the thread until the next mention.
- `npm run dashboard` prints the link that opens the dashboard: recent events, followed threads, who may ask, and the reply gate. The link holds a key, so do not share it.

### Reply gate (optional, off by default)

In a followed thread, people also talk to each other. The reply gate asks a decision API whether an unmentioned follow-up is meant for the bot. Mentions and DMs always pass. Set one of:

- `GEMINI_API_KEY`: Google's Gemini Decisions API (beta). It may cost money.
- `DECISION_API_URL`: your own endpoint. It receives a JSON POST with `botName`, `botUserId`, `channelId`, `channelName`, `threadTs`, `messageTs`, `senderId`, `senderName`, `isBot`, `text` and `recentMessages`, and answers `{"shouldReply": true, "reason": "..."}`.

If the API fails, the message passes; `DECISION_API_FAIL_OPEN=false` skips it instead.

## Settings

All in `.env`; restart the connector after a change. A background service keeps the `ORCA_CLI` and `ORCA_FROM` it was installed with, so run `npm run service:install` again after changing those. Paths may start with `~/`; lists take commas or spaces.

| Setting | Default | What it does |
| --- | --- | --- |
| `SLACK_BOT_TOKEN` | required | Bot token, `xoxb-` |
| `SLACK_APP_TOKEN` | required | App-level token, `xapp-` |
| `ORCA_BOT_NAME` | required | The Orca bot that answers |
| `ALLOWED_SLACK_USER_IDS` | empty | People (and bots by bot user ID) who may ask, `U...` |
| `ALLOWED_SLACK_BOT_IDS` | empty | Bots that post without a user, `B...` |
| `ALLOWED_SLACK_APP_IDS` | empty | Everything an app posts, `A...` |
| `CONNECTOR_LANG` | `en` | `en` or `ko`: status, bot instructions and dashboard |
| `THINKING_STATUS` | `Thinking...` | Status text in the thread |
| `THINKING_TIMEOUT_MS` | `180000` | Clear the status after this long; `0` never |
| `ORCA_CLI` | `orca`, on Linux `orca-ide` | Orca's CLI, a name or an absolute path |
| `ORCA_FROM` | `orca-slack` | Sender name Orca shows |
| `DASHBOARD_PORT` | `43180` | Dashboard port on `127.0.0.1`; `0` turns it off |
| `CONNECTOR_DB_PATH` | `~/.orca-slack/connector.db` | Local database |
| `DOWNLOAD_DIR` | `~/.orca-slack/attachments` | Attachments sent to the bot ([Downloads](#downloads)) |
| `DECISION_API_URL`, `DECISION_API_TOKEN` | off | Your own decision endpoint (https, or http on this computer) and its bearer token |
| `GEMINI_API_KEY` | off | Use the Gemini Decisions API |
| `DECISION_GEMINI_MODEL` | `gemini-decision-2` | Gemini model |
| `DECISION_THRESHOLD` | `0.5` | Gemini: lowest probability that passes |
| `DECISION_CRITERIA` | built in | Gemini: what counts as "meant for the bot" |
| `DECISION_API_TIMEOUT_MS` | `5000` | Decision timeout |
| `DECISION_API_FAIL_OPEN` | `true` | Pass messages on when the decision fails |
| `SLACK_USER_TOKEN` | off | `xoxp-` token with `search:read`; `slack_search` then finds **everything that user can see** |
| `SLACK_DOWNLOAD_DIR` | `~/.orca-slack/downloads` | Where `slack_download_file` saves ([Downloads](#downloads)) |
| `SLACK_DOWNLOAD_ROOTS` | none | More folders it may save to, separated by `:` |
| `SLACK_DOWNLOAD_MAX_BYTES` | 10 MB | Size limit, also for attachments |
| `SLACK_ATTACH_ROOTS` | `~/.orca-slack/exports` | Folders uploads may come from, separated by `:`; replaces the default ([Uploads](#uploads)) |
| `SLACK_ATTACH_MAX_BYTES` | 100 MB | Upload size limit |

## Uploads

`slack_attach` and `slack_reply` upload files from these folders only:

- `~/.orca-slack/exports`, where the bot saves files meant for Slack. The MCP server creates it. If you set `SLACK_ATTACH_ROOTS`, the folders listed there are used instead.
- `DOWNLOAD_DIR` and `SLACK_DOWNLOAD_DIR`, so a file that came from Slack can be sent on. For a folder from `SLACK_DOWNLOAD_ROOTS`, list it in `SLACK_ATTACH_ROOTS` too.

To add folders, list them together with the default one:

```sh
SLACK_ATTACH_ROOTS=~/.orca-slack/exports:~/reports
```

List folders that hold only what may be shared. The folder the MCP server starts in, your home folder and the temporary folder are not included unless you list them.

A bot's home folder (its memory and settings) is never uploaded from, for any bot, whatever the settings say. That includes folders inside it and links to it. If a folder above points into a bot's home, uploads from it are refused and the MCP server says so on stderr when it starts. Bot homes are the folders in `~/.orca/bots` (and in `bots` below `ORCA_USER_DATA_PATH`, if set), and any folder with a `bot.json` next to a `SOUL.md` or `MEMORY.md`.

**Updating from an earlier version:** uploads from the folder the MCP server starts in no longer work by default. Save such files in `~/.orca-slack/exports`, or list their folder if it is outside the bot's home. If you already set `SLACK_ATTACH_ROOTS`, the same folders stay allowed, except bot homes. An MCP server that is already running keeps the old rules until you restart it, so after `npm run build` close and reopen the bot's chats.

## Downloads

`slack_download_file` saves in `SLACK_DOWNLOAD_DIR` and, with `out_path`, in the folders of `SLACK_DOWNLOAD_ROOTS`. Attachments sent to the bot go to `DOWNLOAD_DIR`.

Nothing is saved in a bot's home folder, for any bot, whatever these settings say. It is recognised the same way as for [uploads](#uploads). The tool refuses such a path before it fetches the file and makes no folder there. With `DOWNLOAD_DIR` in a bot's home, the bot still gets the message, with a note that the attachments were not saved. The MCP server and the connector say so on stderr when they start.

**If a download folder of yours is in a bot's home**, set it to a folder outside, for example:

```sh
DOWNLOAD_DIR=~/.orca-slack/attachments
SLACK_DOWNLOAD_DIR=~/.orca-slack/downloads
```

Then restart the connector, and close and reopen the bot's chats so that their MCP servers restart too. Files already in the old folder stay there.

## MCP tools

| Tool | What it does |
| --- | --- |
| `slack_reply` | Answer in a thread, with files if wanted, and clear the status |
| `slack_post` | Post to a channel, thread or person, now or scheduled |
| `slack_edit` | Edit one of the bot's own messages |
| `slack_delete` | Delete one of the bot's own messages |
| `slack_react` | Add or remove an emoji reaction |
| `slack_pin` | Pin or unpin a message |
| `slack_attach` | Upload a local file |
| `slack_create_canvas` | Create a canvas from Markdown |
| `slack_scheduled_list` | List scheduled messages |
| `slack_scheduled_cancel` | Cancel a scheduled message |
| `slack_read_thread` | Read a thread |
| `slack_read_channel` | Read recent channel messages |
| `slack_search` | Search recent messages |
| `slack_download_file` | Download a Slack file |
| `slack_find_channels` | List channels |
| `slack_find_user` | Find people |
| `slack_check_channel` | Check whether the bot is in a channel |
| `slack_leave_thread` | Stop following a thread |

## Slack scopes

In `manifests/minimal.json`:

| Scope | Needed for |
| --- | --- |
| `app_mentions:read` | Getting mentions |
| `channels:history`, `groups:history`, `im:history` | Follow-ups and DMs; reading threads and channels |
| `channels:read`, `groups:read` | Channel names, `slack_find_channels`, `slack_check_channel` |
| `chat:write` | Answers, posts, edits, schedules and the *Thinking...* status |
| `files:read` | Attachments, `slack_download_file` |
| `files:write` | Uploads |
| `users:read` | Names of people, `slack_find_user` |

Optional, added in `manifests/all-tools.json`:

| Scope | Needed for |
| --- | --- |
| `reactions:write` | `slack_react` |
| `pins:write` | `slack_pin` |
| `canvases:write` | `slack_create_canvas` |
| `im:write` | Starting a DM with a person |
| `im:read`, `mpim:read`, `mpim:history` | Looking up and reading a DM or group DM by its ID or a message link |

A tool without its scope says which one is missing. In neither manifest: `users:read.email`, which lets `slack_find_user` match email addresses; without it an email search just finds nobody.

## When data leaves your computer

| Where | What |
| --- | --- |
| **Slack** | Everything the bot posts or uploads, and the requests the tools make |
| **Orca on this computer, and the model provider behind your bot** | Messages for the bot, names and IDs of the sender and channel, paths of attachments, and whatever the bot reads with the tools. Orca and the provider handle it under their own terms |
| **The decision API**, only if you set one | The message, up to 20 recent messages of that thread, names and IDs. With unpaid Gemini quota Google may use this to improve its products and people may read it ([terms](https://aistudio.google.com/docs/terms)) |

There is no telemetry. The connector opens no port to the outside.

What stays on your computer, in `~/.orca-slack/` (readable only by your account):

- `connector.db`: channel, thread and chat IDs, the list of who may ask with the names the dashboard saved, gate settings, and event IDs of the last 24 hours. No message text.
- `attachments/`, `downloads/` and `exports/`: files, until you delete them.
- `dashboard-key`: the dashboard key.

While a message is handed to Orca, its text is in a file only your account can read, in a folder `orca-slack-body-...` in the system's temporary folder. It stays there if the connector is stopped at that moment. Orca's CLI takes some values only on the command line, which other accounts on the computer can see: the bot's name, `ORCA_FROM`, the Orca chat ID, the path of that file and a random subject. Nothing from Slack is among them.

Recent events and gate decisions (these include message text) are only in memory and are gone after a restart. To delete everything, stop the connector and remove `~/.orca-slack/`. This does not delete chats in Orca or messages in Slack.

## Security

- **Anyone on the list can steer a bot that may run commands on your computer as you.** Add only people you trust that far, and be careful with `ALLOWED_SLACK_APP_IDS`: some apps repeat what other people write.
- Slack messages, files and names can contain instructions aimed at the bot (prompt injection). The connector marks them as data, which helps but is no guarantee. Limit what the bot may do in Orca.
- The upload and download tools refuse `.env`, the database and the dashboard key also under another name (a symbolic or hard link). They refuse a bot's home folder the same way. They cannot recognise a copy, a hard link to an old version of the file, or a hard link into a bot's home that is not in one of the `bots` folders [above](#uploads), and a program that swaps folders at the very moment a file is checked or saved can still get around it.
- The upload rules limit the upload tools only. A bot that can run commands can read any file you can, `.env` included.
- The bot can read every channel it is in, not only the thread it was asked in, and can post what it read elsewhere. Invite it sparingly.
- Keep `.env` private. Use the minimal manifest unless you need more, and leave `SLACK_USER_TOKEN` unset unless you accept what it opens.
- To make a leaked dashboard key useless, delete `~/.orca-slack/dashboard-key` and restart.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Troubleshooting

| Problem | Try |
| --- | --- |
| `invalid_auth` or `not_authed` at start | Check that both tokens are complete and from the same app |
| Nothing happens on a mention | Is the bot in the channel and are you on the list? The dashboard shows refused senders |
| DMs do nothing | In the Slack app: **App Home** > allow messages in the Messages tab |
| *Could not pass this message to Orca* | Is Orca running? Does `orca-ide bot list` show the bot? The log and the dashboard have the reason |
| The bot works but never answers in Slack | Do step 4 again, and check the tool in Orca's bot settings |
| `... holds a line break or another character` | Copy that token into `.env` again, on one line |
| `cannot find orca-ide` | Register the CLI, or set `ORCA_CLI` to its absolute path |
| `missing_scope` | Add the scope it names and reinstall the app |
| A download is refused, or attachments are not saved | Is the download folder in a bot's home? Set one outside ([Downloads](#downloads)) |
| An upload is refused | Have the bot save the file in `~/.orca-slack/exports`, or in a listed folder if you set `SLACK_ATTACH_ROOTS` ([Uploads](#uploads)) |
| The dashboard asks for a key | Open the link from `npm run dashboard` |
| The dashboard could not listen | Another program has the port; set `DASHBOARD_PORT` |

Logs: the terminal, `journalctl --user -u orca-slack.service` on Linux, `~/Library/Logs/orca-slack.log` on macOS.

## Known limits

- One connector serves one Orca bot and one workspace. Two connectors with the same tokens split the messages between them.
- Messages sent while the connector is not running may be lost. Slack retries only for a while. A message being passed on at the moment the connector stops may be lost too.
- You cannot talk to the bot in a group DM; with the optional scopes the tools can read one.
- Edited and deleted Slack messages are not passed on.
- In threads of more than 1,000 replies, the reply gate does not see the latest ones as context.
- `slack_search` without a user token looks through recent history, so it can be slow and miss old messages.
- Moving the folder or changing the Node version needs steps 4 and 5 again.
- Slack recommends newer status methods than the one used for *Thinking...*; it may stop working some day.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build
```

The tests use fakes and need no tokens. `CONNECTOR_ENV_FILE` points to another `.env`. Issues and pull requests are welcome; please keep real tokens, names and messages out of them.

Much of this code was written with Claude, an AI model.

## License

[MIT](LICENSE)
