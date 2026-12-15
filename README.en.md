# Antigravity · native + magpie

[简体中文](README.md) | English

`magpie-agy-native` is a [magpie](https://github.com/yetone/magpie) plugin that adds magpie's models to Antigravity's own model list, in the desktop app and in `agy` in the terminal.

- Antigravity stays signed in to Google, and none of Google's models go away.
- magpie's models come after Google's. You can pick them in the model picker, and the Orchestrator can use them as its orchestrator or executor model.
- The app is not modified or re-signed; turn the plugin off and everything is as before.

## Who it's for

- You use Antigravity, have other models in magpie (API keys, subscriptions, routing groups), and want to use them in Antigravity.
- You have tried magpie's built-in Antigravity integration (gateway mode) but want to keep your Google sign-in. In gateway mode Antigravity no longer talks to Google, so Google's own models and account features such as `/boost` and `/teamwork` go away.
- You want long conversations compacted at the model's real context window instead of at 256K.

It supports macOS, Linux and Windows. The whole path has been tested on macOS and Windows. On Linux the plugin's own parts are tested on GitHub Actions and on a server, but haven't yet run with Antigravity. See [Things to know](#things-to-know).

From 0.1.13, Google traffic goes through Go, addressing the old Bun TLS and extra-header differences. Google may still be able to tell this from the stock client; the boundaries are under [Things to know](#things-to-know).

## Quick start

Requirements: Antigravity and magpie installed, and magpie running. Tested on macOS with Antigravity 2.36.0, agy 1.5.20 and magpie 0.1.5195.

1. If the built-in **Antigravity** row on magpie's **Agents** page is on, turn it off.
2. Install the plugin. If `magpie` is not on your PATH, use `/Applications/magpie.app/Contents/MacOS/magpie` on macOS, or `magpie.exe` on Windows:

   ```sh
   magpie plugin add github:hina1016/magpie-agy-native
   ```

   If GitHub can't be reached from magpie, download the repository first and install it with `magpie plugin add <local path>`.

3. On the **Agents** page, turn on **Antigravity · native + magpie**.
4. Restart Antigravity. For `agy`, open a new terminal.
5. Open Antigravity's model picker: magpie's models come after Google's, tagged `magpie`. In a terminal, `agy models` lists them and `agy --model magpie-…` picks one.

**To change which models are added**: tick them in the row's model list filter on the Agents page, then restart Antigravity.

**To see which model each turn went to**:

```sh
tail -f ~/.config/magpie/agy-native/daemon.log
```

On Windows (PowerShell):

```powershell
Get-Content -Wait "$HOME\.config\magpie\agy-native\daemon.log"
```

## Features

- **Added, not replaced**: Google's catalogue entries stay as they are, and magpie's come after them, tagged `magpie`. A model with reasoning levels gets a level submenu, as Gemini does.
- **All of magpie behind it**: requests for magpie's models are served by magpie's gateway, so every provider, subscription and routing group magpie supports works, and its failover, usage tracking and privacy redaction apply as usual. Chat, tool calls and reasoning levels have been tested; image input has not been tested on its own.
- **Compaction at the real window**: a magpie model is compacted at its own context window, not at the 256K cap Antigravity puts on Google-hosted models. A model with a 922K window and 128K of output, for example, is compacted at about 790K tokens.
- **Orchestrator**: a magpie model can be the orchestrator model or the executor model, and can be mixed with Google's: Gemini plans, say, and a magpie model carries the plan out.
- **`agy` in the terminal too**.
- **No change to the app**: Antigravity is not modified or re-signed, and it keeps updating itself. Turn the row off and Antigravity goes straight to Google again.
- **Low upkeep**: the local endpoint is a process of its own, so a restart of magpie's plugin host doesn't take it down, and after a plugin update it is replaced by the new version without cutting off requests in flight.

### Options

Set them with `magpie plugin options magpie-agy-native '{…}'`, or with Options on the plugin page.

| Option | Default | Description |
| --- | --- | --- |
| `port` | `47390` | Port of the local endpoint, which listens on 127.0.0.1 only. |
| `shell` | `all` | `all`: every interactive shell exports `CLOUD_CODE_URL`, so `agy` in a terminal gets the models too; `app`: the Antigravity app only; `off`: shell profiles are left alone and you set `CLOUD_CODE_URL` yourself. Windows has no shell profile to write: there `all` and `app` both set `CLOUD_CODE_URL` in your user environment (see below), and `off` doesn't. |
| `maxEntries` | `120` | The most entries to add; each reasoning level counts as one. |
| `orchestrator` | `both` | The Orchestrator roles magpie models can take: `both` (orchestrator and executor), `executors` (executor only), or `off` (neither; flag polls are then no longer kept on Cloud Code, see below). |
| `upstream` | `https://daily-cloudcode-pa.googleapis.com` | Google's Cloud Code address. |
| `proxy` | empty | HTTP proxy for the connection to Google; when empty, `HTTPS_PROXY` is used. |
| `apiProvider` | `API_PROVIDER_OPENAI_RESPONSES_VERTEX` | The apiProvider the added entries declare. A Google one brings the 256K cap back. |

## Things to know

- **Platforms**: the whole path has been tested on macOS (Apple Silicon) and Windows 11. On Windows, Antigravity App 2.37.0 listed magpie's models, and both Google turns and magpie turns worked. On Linux only the plugin's side has run, with magpie on a server: the endpoint, the shell block, and requests passed on to magpie all work. It hasn't been used with Antigravity there yet. On all three, GitHub Actions runs all the tests under node and under the Bun magpie uses. It also checks what the plugin relies on from the system: one endpoint per port, an endpoint that outlives magpie's plugin host, and on Windows a volatile user variable reaching programs started afterwards. WSL hasn't been tried. Issues are welcome.
- **An undocumented mechanism**: the rerouting relies on `CLOUD_CODE_URL`, an environment variable Antigravity's language server honors. Google doesn't document it, and a later version may drop it. If that happens, the plugin just stops having an effect; Antigravity itself keeps working.
- **Not together with gateway mode**: while magpie's built-in Antigravity row (gateway mode) is on, Antigravity doesn't talk to Google, so there is no Google catalogue to add to.
- **It changes your shell profile** (macOS, Linux):
  - When the row is turned on, the plugin writes a marked block into your login shell's profile (`~/.zshrc` for zsh). On Linux it also writes one into `~/.bashrc` if you use bash, since bash in a Linux terminal reads only that. The block exports `CLOUD_CODE_URL` only in an interactive shell, while the local endpoint is up and its reply says it is this plugin. It asks with curl, or with wget where there is no curl, and does nothing with neither. If another program holds the port, the block does nothing: Antigravity goes straight to Google, and your Google token isn't sent to that program.
  - Before the first change, the original file is backed up to `~/.config/magpie/agy-native/backups/`.
  - When the row is turned off, the block is taken out and the file is as it was before. A profile the plugin created is deleted once it is empty again.
  - If you remove the plugin while its row is on, the local endpoint takes the block out itself within two minutes. If the endpoint isn't running then, delete the lines from `# >>> magpie agy-native >>>` to `# <<< magpie agy-native <<<` yourself. They can be in `~/.zshrc`, `~/.bash_profile`, `~/.bash_login`, `~/.profile`, `~/.bashrc` or `~/.config/fish/config.fish`. Until you do, the block does nothing, as no endpoint of this plugin answers on the port.
  - If you'd rather the plugin left your shell profile alone, set `shell` to `off` and set `CLOUD_CODE_URL` yourself.
- **It changes your user environment** (Windows):
  - Antigravity on Windows reads no shell profile, so there the plugin sets `CLOUD_CODE_URL` in your user's volatile environment, `HKCU\Volatile Environment`. It is set only while the local endpoint is up and its reply says it is this plugin. It is taken out when the row is turned off, when `shell` is `off`, when another program holds the port, and by the endpoint itself as it stops.
  - Programs started after it is set see it, `agy` in a new terminal included; programs already running don't, so restart Antigravity. `shell` set to `app` does the same: on Windows it can't be limited to the app.
  - Windows empties that key when you sign out, so nothing of it is left after a restart. `HKCU\Environment`, which `setx` writes, isn't touched.
  - If the endpoint exits unexpectedly while magpie isn't running, the variable stays until magpie's next check (every 30 seconds) or until you sign out, and an Antigravity started in between can't reach Google; starting magpie puts it right. To take it out yourself: `Remove-ItemProperty 'HKCU:\Volatile Environment' CLOUD_CODE_URL`.
- **Changes take a restart**: after turning the row on or off, or changing the models it adds, restart Antigravity; for `agy`, open a new terminal.
- **All of Antigravity's Google traffic goes through the local endpoint**: every request passes `127.0.0.1:47390`. While the row is on and magpie is running, the plugin starts the endpoint again whenever it exits. Until it is back, an Antigravity that is already running can't reach Google; restarting Antigravity connects it to Google directly.
- **Quitting magpie leaves the endpoint running**: an Antigravity that is already running keeps using Google's models, and magpie's once magpie is back. Once magpie has been gone for over 2 minutes and nothing has used the endpoint for 30 (so Antigravity is closed too), the endpoint takes the block out (on Windows, the variable) and exits, and an Antigravity started after that goes to Google directly. Starting magpie again puts it all back. Time the computer spends asleep counts toward neither.
- **Updating the plugin** (`magpie plugin update`): the new version's endpoint starts first and takes over only once the old one has no request in flight, so a running task isn't cut off. If requests never stop for 30 minutes, the old endpoint makes way anyway, and whatever is still running then is cut off.
- **The Orchestrator trade-off**: the configuration Google sends makes Antigravity move its flag polls to the new AICode service. That route doesn't pass the local endpoint, and a few minutes later magpie's models drop out of the Orchestrator's candidate lists. To keep them there, the plugin sets `use-aicode-mendel` to false, so flag polls stay on Cloud Code. Google can see this difference. If you don't use the Orchestrator, set `orchestrator` to `off`.
- **Account risk**:
  - From 0.1.13, Google requests use a bundled Go 1.27.4 client instead of the old Bun `fetch`. Go adds no `Accept: */*`, `Connection: keep-alive` or similar headers of its own. It uses Go's `crypto/tls` and advertises only HTTP/1.1 in ALPN. In isolated HTTPS sampling against Antigravity 2.36.0 on this Mac, its cipher suites, curves, signature algorithms and TLS extension order matched the stock language server. The original uses Google's internal Go 1.28 build; this plugin uses public Go 1.27.4, so other versions, platforms and proxies cannot be assumed identical.
  - If no Go binary exists for the platform or it cannot start, the plugin falls back to the old Bun transport and reports `bun-fallback` in the log and health metadata. The old TLS and extra-header differences remain in that case. Once Go has taken a request, a failure never replays it through Bun.
  - Request bodies and Antigravity's headers still go to Google unchanged, but Go serializes ordinary headers according to `net/http` rules rather than preserving Bun's arbitrary order.
  - When one conversation mixes models, Google also sees turns its models didn't write (see [Privacy](#privacy)).
  - So Google can tell this setup from the stock client, and there is no guarantee your use won't be noticed or limited. Whether to use the plugin, and whether that fits the terms of service, is your call.
- **A limit on entries**: by default at most 120 entries are added. Also, magpie gives this row only some of its models by default; you can change that on the Agents page.

## Privacy

**Requests for magpie's models** go to magpie only, and magpie sends them on to the provider you set up. They don't pass Google and don't carry your Google token. magpie's privacy redaction applies to them if you have it on.

**Requests for Google's models** pass the local endpoint to Google with their bodies unchanged (for how the connection differs, see the account risk under [Things to know](#things-to-know)); the endpoint doesn't log their content.

From 0.1.15, while the row is on, the plugin reports usage when `generateContent` or `streamGenerateContent` returns `usageMetadata`. In magpie's Usage page, filter by `agy-native` and `reported` to see these calls. Magpie estimates the cost from its own prices and leaves the gateway key's budget untouched. Missing usage is skipped. A failed report only writes a warning and never repeats the generation.

The report includes the time, duration, HTTP status, model, reasoning level, request type, token counts and a request ID for deduplication (a SHA-256 hash of the request body if the ID is missing). The prompt, reply and Google token stay out of it. If the reporting endpoint rejects `kind` or `wire`, the plugin omits the rejected field and uses `req` in place of `wire` for the original model ID. When `kind` is unavailable, `daemon.log` still shows the request type.

**What still goes to Google**: both of these come from Antigravity itself, not from this plugin.

- When you switch back to a Google model in a conversation, the whole history goes to Google, magpie's turns included.
- Antigravity's safety check (Gemini Flash Lite) sends excerpts of the last few steps, and it also writes the checkpoint summaries of long conversations.

**Files kept on your machine**:

| Path | Contents |
| --- | --- |
| `~/.config/magpie/agy-native.json` | Written by magpie: on or off, the gateway address, this row's key and its model list |
| `~/.config/magpie/agy-native/daemon.log` | The endpoint's log: which model each turn went to, how long it took and its token counts, and which header a refused request was refused for; no request content or tokens |
| `~/.config/magpie/agy-native/placeholders.json` | The placeholder number of each magpie entry, so a saved model setting still names the same model after a restart |
| `~/.config/magpie/agy-native/signature-vault.json` | The reasoning signatures magpie's models put on tool calls; at most 5000, kept for 30 days |
| `~/.config/magpie/agy-native/backups/` | Backups of shell profiles from before their first change, and which profiles the plugin created |

On Windows, `~` is `%USERPROFILE%`.

**Local only**: the endpoint listens on `127.0.0.1` only and serves only Antigravity and agy on this computer:
- the Host has to be `127.0.0.1:<port>` or `localhost:<port>`;
- a request that carries `Origin` or any `Sec-Fetch-*` header, as a browser's requests do, is refused;
- a generation request also has to be `Content-Type: application/json`.

So a web page can't use magpie's models through it, or reach Google through it. Its control routes also need a local token.

## License

[MIT](LICENSE).

- Inspired by [AGY Lab](https://github.com/Fanch-hui/agy-lab): put a local endpoint between the language server and Google, add entries to the model catalogue, and serve those entries' generation requests. No AGY Lab code is used.
- The two go about it differently. AGY Lab rebuilds and re-signs a copy of the app, and patches the language server and the UI. This project leaves the app alone: `CLOUD_CODE_URL` reroutes it, the entries' `apiProvider` keeps them clear of the 256K cap, a flag puts them on the Orchestrator's lists, and magpie serves the models. See [NOTICE.md](NOTICE.md).
- The plugin icon is Antigravity's logo, taken from the icons magpie ships (MIT); the logo itself is Google's.
- Antigravity, agy and Google Cloud Code are Google's products. This project is not affiliated with Google, with magpie's authors, or with AGY Lab.
