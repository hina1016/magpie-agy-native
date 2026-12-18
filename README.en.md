# Antigravity · native + magpie

[简体中文](README.md) | English

`magpie-agy-native` is a [magpie](https://github.com/yetone/magpie) plugin that adds magpie's models to Antigravity's own model list, in the desktop app and in `agy` in the terminal.

- Antigravity stays signed in to Google, and none of Google's models go away.
- magpie's models come after Google's. You can pick them in the model picker, and the Orchestrator can use them as its orchestrator or executor model.
- Antigravity keeps its original signature and updates as usual.

> [!IMPORTANT]
> **Credentials and privacy in 0.1.17**
>
> - The old Windows launcher copied the entire environment, triggering the “Reads credentials” warning. Version 0.1.17 passes only selected variables. The plugin does not look up passwords in the system keychain, open Google sign-in files, query provider key stores or read Antigravity settings.
> - **Your Google sign-in token passes through the local endpoint in memory** on the way to approved Google Cloud Code services. The plugin keeps it out of files, logs and requests to magpie. Google can still receive conversation history when you switch models and excerpts for safety checks.
> - **Loopback connections use no gateway key.** The plugin ignores the local key supplied by magpie. Non-loopback addresses, including some WSL setups, still require storing and sending a key. Gateways that require authentication on loopback are currently unsupported.
> - On macOS and Linux the default `shell=all` reads and edits entire shell profiles. **Any keys in these files are also read into memory.** Full backups require opting in via `backupProfiles`. To prevent all profile access, select `shell=off` before enabling the row. When switching from automatic mode, turn the row off first, wait for removal of the old block or Windows variable, then select `off` and turn the row back on. See [Privacy](#privacy) for migration steps and local files.

## Who it's for

- You use Antigravity, have other models in magpie (API keys, subscriptions, routing groups), and want to use them in Antigravity.
- You have tried magpie's built-in Antigravity integration (gateway mode) but want to keep your Google sign-in. In gateway mode Antigravity no longer talks to Google, so Google's own models and account features such as `/boost` and `/teamwork` go away.
- You want long conversations compacted at the model's real context window instead of at 256K.

It supports macOS, Linux and Windows. The whole path has been tested on macOS and Windows. On Linux the plugin's own parts are tested on GitHub Actions and on a server, but haven't yet run with Antigravity. See [Things to know](#things-to-know).

From 0.1.13, Google traffic goes through Go, addressing the old Bun TLS and extra-header differences. Google may still be able to tell this from the stock client; the boundaries are under [Things to know](#things-to-know).

## Quick start

Install Antigravity and magpie and keep magpie running. On macOS, 0.1.16 was tested with agy 1.6.0, magpie 0.1.6482 and local model stubs for chat, tools, routing groups and collaboration. The desktop environment and catalogue interfaces were checked on Antigravity 2.41.3. The last full desktop test on macOS used 2.36.0.

1. If the built-in **Antigravity** row on magpie's **Agents** page is on, turn it off.
2. Install the plugin. If `magpie` is not on your PATH, use `/Applications/magpie.app/Contents/MacOS/magpie` on macOS, or `magpie.exe` on Windows:

   ```sh
   magpie plugin add github:hina1016/magpie-agy-native
   ```

   If GitHub can't be reached from magpie, download the repository first and install it with `magpie plugin add <local path>`.

3. Check the shell mode in plugin options. For no shell profile access, choose `shell=off` first. Then enable **Antigravity · native + magpie** on the **Agents** page.
4. In automatic mode, restart Antigravity or open a new terminal for `agy`. In manual mode, set `CLOUD_CODE_URL` as described under [Privacy](#privacy).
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
- **The magpie gateway** handles the providers, subscriptions, routing groups, failover, usage tracking and redaction you have configured. Image attachments reached a local test provider. Recognition depends on the model.
- **Compaction at the real window**: a magpie model is compacted at its own context window, not at the 256K cap Antigravity puts on Google-hosted models. A model with a 922K window and 128K of output, for example, is compacted at about 790K tokens.
- **Orchestrator**: a magpie model can be the orchestrator model or the executor model, and can be mixed with Google's: Gemini plans, say, and a magpie model carries the plan out.
- **`agy` in the terminal too**.
- **No change to the app**: Antigravity is not modified or re-signed, and it keeps updating itself. In automatic mode, turn the row off and restart the client to connect directly to Google. In manual mode, remove your own `CLOUD_CODE_URL` first.
- **Low upkeep**: the local endpoint is a process of its own, so a restart of magpie's plugin host doesn't take it down, and after a plugin update it is replaced by the new version without cutting off requests in flight.

### Collaboration and reasoning levels

- **Orchestrator** plans and executes in one conversation. In the app, use Settings → Models → Orchestrator Settings. In the CLI, select Orchestrator in `/model` and press Tab to choose Planner, Executor and the effort for each. Choosing the same model and effort for both runs one agent. For `orchestrator.planner` and `orchestrator.executor` in `--settings`, copy the full display names including effort from the second column of `agy models`. In tests, agy 1.6.0 sometimes fell back to the default Google pair for first-column IDs here. Ordinary `--model` accepts IDs.
- **`/swarm`** runs workers in parallel. You can select separate models for them from the picker. **`/boost`** lets the client coordinate subagents. The `orchestrator` option controls neither command.
- **`/teamwork`** can force a Google model for child agents. Set `teamwork` to `inherit` in plugin options and restart the client to allow children to inherit their parent's model. This applies to Google parent models too and may change costs or quota usage. It requires Teamwork to be available on the account and the server to send the relevant flag. Explicit model choices, safety checks and summaries may still use Google. Availability depends on your account and client. Each agent contributes to usage.
- **Reasoning levels** depend on the gateway. When translating between APIs, magpie 0.1.6482 maps `none` and `minimal` to `low` and `ultra` to `max`. Starting in 0.1.16 the picker omits these three aliases. Models with only those levels get one entry using the model default. Reselect the model in conversations saved with a hidden level. Providers that support `persistent` can keep it. Other routes may use their highest available effort.

### Options

Use Options on the plugin page. In a terminal, find the installed plugin with `magpie plugin list` and read the current settings with `magpie plugin options "<spec>"`. For a local installation, the spec is the full path to the plugin directory. In magpie 0.1.6482, `magpie plugin options "<spec>" '{…}'` replaces the entire options object. Include any custom settings you want to keep.

| Option | Default | Description |
| --- | --- | --- |
| `port` | `47390` | Port of the local endpoint, which listens on 127.0.0.1 only. |
| `shell` | `all` | `all` covers the app and interactive shells. `app` covers the app only. On Windows both set the volatile user variable. `off` skips all profile access and cleanup, and leaves the Windows variable alone. |
| `backupProfiles` | `false` | In automatic mode on macOS and Linux, set to `true` to copy the whole existing profile before first adding the block. Copies may include secrets. |
| `maxEntries` | `120` | The most entries to add; each reasoning level counts as one. |
| `orchestrator` | `both` | Offer magpie models for `both` roles, as `executors` only, or for neither role (`off`). |
| `teamwork` | `native` | Keep the client's model selection with `native`, or allow children to use the parent model with `inherit`. |
| `upstream` | `https://daily-cloudcode-pa.googleapis.com` | Only approved Google Cloud Code HTTPS origins can receive sign-in tokens. Other remote origins are rejected. |
| `proxy` | empty | HTTP(S) proxy for Google. Defaults to `HTTPS_PROXY`. Invalid proxies block forwarding. Keep passwords out of screenshots and bug reports. |
| `apiProvider` | `API_PROVIDER_OPENAI_RESPONSES_VERTEX` | The apiProvider the added entries declare. A Google one brings the 256K cap back. |

## Things to know

- **Platforms**: past releases were tested on macOS (Apple Silicon) and Windows 11. Version 0.1.17 was tested on macOS for keyless local model calls and usage reporting. The revised Windows launcher still needs testing on Windows. On Windows, Antigravity App 2.37.0 listed magpie's models, and both Google turns and magpie turns worked. On Linux only the plugin's side has run, with magpie on a server: the endpoint, the shell block, and requests passed on to magpie all work. It hasn't been used with Antigravity there yet. On all three, GitHub Actions runs all the tests under node and under the Bun magpie uses. It also checks what the plugin relies on from the system: one endpoint per port, an endpoint that outlives magpie's plugin host, and on Windows a volatile user variable reaching programs started afterwards. WSL hasn't been tried. Issues are welcome.
- **An undocumented mechanism**: the rerouting relies on `CLOUD_CODE_URL`, an environment variable Antigravity's language server honors. Google doesn't document it, and a later version may drop it. If that happens, the plugin just stops having an effect; Antigravity itself keeps working.
- **Not together with gateway mode**: while magpie's built-in Antigravity row (gateway mode) is on, Antigravity doesn't talk to Google, so there is no Google catalogue to add to.
- **It changes your shell profile** (macOS, Linux):
  - When the row is turned on, the plugin writes a marked block into your login shell's profile (`~/.zshrc` for zsh). On Linux it also writes one into `~/.bashrc` if you use bash, since bash in a Linux terminal reads only that. The block runs in interactive shells for `all` and when Antigravity reads the environment for `app`. It checks the local endpoint with curl or wget and exports `CLOUD_CODE_URL` only if the reply contains the plugin name. This check cannot authenticate a local program.
  - By default the plugin records managed filenames and creates empty markers for new files. Enable `backupProfiles` to copy original profiles to `~/.config/magpie/agy-native/backups/`.
  - When the row is turned off, the block is taken out and the file is as it was before. A profile the plugin created is deleted once it is empty again.
  - If you remove the plugin while its row is on, the local endpoint takes the block out itself within two minutes. If the endpoint isn't running then, delete the lines from `# >>> magpie agy-native >>>` to `# <<< magpie agy-native <<<` yourself. They can be in `~/.zshrc`, `~/.bash_profile`, `~/.bash_login`, `~/.profile`, `~/.bashrc` or `~/.config/fish/config.fish`. Until you do, the block does nothing, as no endpoint of this plugin answers on the port.
  - These changes and cleanup apply only to `all` and `app`. In `off` mode the plugin neither reads nor edits profiles, even to remove a previous block.
- **It changes your user environment** (Windows):
  - Automatic mode sets `CLOUD_CODE_URL` in `HKCU\Volatile Environment` only after the local endpoint passes its health check. The plugin removes its own value when the row is turned off, another program takes the port or the endpoint exits. In `off` mode it leaves this variable alone, including during shutdown.
  - Programs started after it is set see it, `agy` in a new terminal included; programs already running don't, so restart Antigravity. `shell` set to `app` does the same: on Windows it can't be limited to the app.
  - Windows empties that key when you sign out, so nothing of it is left after a restart. `HKCU\Environment`, which `setx` writes, isn't touched.
  - If the endpoint exits unexpectedly while magpie isn't running, the variable stays until magpie's next check (every 30 seconds) or until you sign out, and an Antigravity started in between can't reach Google; starting magpie puts it right. To take it out yourself: `Remove-ItemProperty 'HKCU:\Volatile Environment' CLOUD_CODE_URL`.
- **Changes take a restart**: after turning the row on or off, or changing the models it adds, restart Antigravity; for `agy`, open a new terminal.
- **All of Antigravity's Google traffic goes through the local endpoint**: every request passes `127.0.0.1:47390`. While the row is on and magpie is running, the plugin starts the endpoint again whenever it exits. Until it is back, an Antigravity that is already running can't reach Google; restarting Antigravity connects it to Google directly.
- **Quitting magpie leaves the endpoint running**: an Antigravity that is already running keeps using Google's models, and magpie's once magpie is back. Once magpie has been gone for over 2 minutes and nothing has used the endpoint for 30 (so Antigravity is closed too), the endpoint exits. Automatic mode also removes the profile block or Windows variable and restores it the next time magpie starts. Manage your own `CLOUD_CODE_URL` in manual mode. Time the computer spends asleep counts toward neither.
- **Updating the plugin** (`magpie plugin update`): the new version's endpoint starts first and takes over only once the old one has no request in flight, so a running task isn't cut off. If requests never stop for 30 minutes, the old endpoint makes way anyway, and whatever is still running then is cut off.
- **Collaboration flags**. Google can switch experiment polling to AICode via `use-aicode-mendel`. When applying the role list or Teamwork inheritance, the plugin keeps this flag false so polls continue through Cloud Code and retain your choices. `teamwork=inherit` also sets `disable-teamwork-forced-flash-model` to true. Google can observe the change in polling. To keep all native flags, set `orchestrator=off` and `teamwork=native` together.
- **Account risk**:
  - From 0.1.13, Google requests use a bundled Go 1.27.4 client instead of the old Bun `fetch`. Go adds no `Accept: */*`, `Connection: keep-alive` or similar headers of its own. It uses Go's `crypto/tls` and advertises only HTTP/1.1 in ALPN. In isolated HTTPS sampling against Antigravity 2.36.0 on this Mac, its cipher suites, curves, signature algorithms and TLS extension order matched the stock language server. The original uses Google's internal Go 1.28 build; this plugin uses public Go 1.27.4, so other versions, platforms and proxies cannot be assumed identical.
  - If no Go binary exists for the platform or it cannot start, the plugin falls back to the old Bun transport and reports `bun-fallback` in the log and health metadata. The old TLS and extra-header differences remain in that case. Once Go has taken a request, a failure never replays it through Bun.
  - Request bodies and Antigravity's headers still go to Google unchanged, but Go serializes ordinary headers according to `net/http` rules rather than preserving Bun's arbitrary order.
  - When one conversation mixes models, Google also sees turns its models didn't write (see [Privacy](#privacy)).
  - So Google can tell this setup from the stock client, and there is no guarantee your use won't be noticed or limited. Whether to use the plugin, and whether that fits the terms of service, is your call.
- **A limit on entries**: by default at most 120 entries are added. Also, magpie gives this row only some of its models by default; you can change that on the Agents page.

## Privacy

### Upgrading and running manually

1. If you used automatic mode, **turn the plugin row off on the Agents page before selecting `shell=off`**. This lets automatic mode remove its old profile block or Windows variable. If you have already switched, see [Things to know](#things-to-know) for the markers to check. Restart any clients already running.
2. An old `agy-native.json` may still contain `gatewayKey` for a local gateway. The new endpoint ignores it. The next time magpie syncs the row it removes the field the old plugin wrote. Old profile backups remain in place and may contain personal settings or secrets. Review them privately before deciding whether to keep them.
3. In `off` mode, confirm the local endpoint is running and pass `CLOUD_CODE_URL` to the client. For example, `CLOUD_CODE_URL=http://127.0.0.1:47390 agy models` sets it for a single command on macOS or Linux. The desktop app needs that variable at launch. Substitute your port if you changed it. Remove your own setting when you stop using the plugin.

### Why older packages could show “Reads credentials”

The [magpie package check](https://github.com/yetone/magpie/blob/v0.1.6651/internal/library/plugin_scan.go#L18-L49) reads source files for every platform. The old Windows launcher copied the entire environment, matching the [environment rule](https://github.com/yetone/magpie/blob/v0.1.6651/internal/skillscan/scan.go#L847-L861). Version 0.1.17 passes only selected system paths, temporary directories, certificate locations, proxy settings and plugin runtime values. These rules reported zero credential warnings for the package. They still flag network use and six bundled native forwarders. Only the one built for this platform starts. A static check cannot verify all runtime behavior.

### Authentication and data flow

- The magpie agent interface provides a gateway URL and key. A User-Agent identifies [local calls](https://github.com/yetone/magpie/blob/v0.1.6482/docs/integrating.md#L44-L56). The plugin ignores the loopback key. If a newer magpie requires a key on this computer, model calls and usage reports can receive HTTP 401. The plugin will not look up a key and retry. Non-loopback connections use the key magpie supplies. Prefer trusted HTTPS gateways.
- The client manages Google sign-in. Allowed HTTPS origins are `daily-cloudcode-pa.googleapis.com`, `cloudcode-pa.googleapis.com`, `daily-cloudcode-pa.sandbox.googleapis.com` and `autopush-cloudcode-pa.sandbox.googleapis.com`. If your old `upstream` points at another remote server, restore the default before upgrading to avoid 502 errors on Google requests. Loopback test servers cannot receive requests with sign-in headers. The forwarder does not follow redirects.
- Automatic mode reads shell profiles to maintain the marked block. Periodic checks inspect only metadata for unchanged files. Upgrading an old installation may require one pass to locate its blocks. The plugin no longer opens Antigravity settings to check gateway mode. Make sure the built-in integration is off.
- The plugin’s proxy setting applies only to Google requests. The endpoint receives the proxy URL and any credentials through a dedicated environment variable and sends them to the Go forwarder over standard input. Local programs with access to the endpoint's environment may also see them. The plugin keeps it out of its own settings file, command lines, logs and health replies. magpie itself may store values you enter in its plugin options.

**Requests for magpie's models** go to magpie only, and magpie sends them on to the provider you set up. They don't pass Google and don't carry your Google token. magpie's privacy redaction applies to them if you have it on.

**Requests for Google's models** pass the local endpoint to Google with their bodies unchanged (for how the connection differs, see the account risk under [Things to know](#things-to-know)); the endpoint doesn't log their content.

While the row is on, the plugin reports usage when `generateContent` or `streamGenerateContent` returns `usageMetadata`. Starting in 0.1.16, Google calls are recorded as `antigravity` for the app and `agy` for the CLI with source `reported`. This lets magpie match the token counts and timing to local session records. Old `agy-native` reports and historical duplicates remain untouched. Filter Google usage by `reported` if a match is ambiguous. Magpie estimates the cost and leaves the gateway key's budget untouched. Missing usage is skipped. A failed report never repeats the generation.

The report includes time, duration, HTTP status, client type, model, reasoning level, token counts and a request ID for deduplication (a SHA-256 hash of the body if the ID is missing). The prompt, reply, session ID and Google token stay out of it. The original model ID goes in `req` unless an older gateway rejects the field. The request type is in `daemon.log`.

**What still goes to Google**: both of these come from Antigravity itself, not from this plugin.

- When you switch back to a Google model in a conversation, the whole history goes to Google, magpie's turns included.
- Antigravity's safety check sends excerpts of the last few steps. The client may also ask Google to summarize a conversation.

**Files kept on your machine**:

| Path | Contents |
| --- | --- |
| `~/.config/magpie/agy-native.json` | Row state, gateway address and model list written by magpie. Only non-loopback connections need a key. |
| `~/.config/magpie/agy-native/options.json` | Endpoint startup settings with the proxy address omitted. |
| `~/.config/magpie/agy-native/control.token` | Private local control token generated by the plugin for shutdown and updates. Keep this private. |
| `~/.config/magpie/agy-native/profiles.json` | Names of profiles managed in automatic mode, without their contents. |
| `~/.config/magpie/agy-native/daemon.log` | The endpoint logs the model, duration, token counts and the name of a rejected header. It omits header values, conversation contents and authentication tokens. |
| `~/.config/magpie/agy-native/placeholders.json` | Model IDs, ownership hashes and placeholder numbers keep similarly named models separate across changes to your filter. Check saved choices if an old binding is ambiguous or if the pool fills and reuses a number. |
| `~/.config/magpie/agy-native/signature-vault.json` | Tool call signatures scoped by session and model, up to 5000 index entries. Loading, reading and writing remove entries aged 30 days or more. Legacy signatures without a known owner are ignored. |
| `~/.config/magpie/agy-native/backups/` | Empty markers for profiles the plugin created, optional full backups and any backups made by previous versions. |

On Windows, `~` is `%USERPROFILE%`.

The endpoint listens only on `127.0.0.1` and checks incoming requests as follows.
- the Host has to be `127.0.0.1:<port>` or `localhost:<port>`;
- a request that carries `Origin` or any `Sec-Fetch-*` header, as a browser's requests do, is refused;
- a generation request also has to be `Content-Type: application/json`.

These checks reject typical browser requests. Other local applications can also send matching requests. Use the plugin on a trusted computer. Control routes also require a local token.

## License

[MIT](LICENSE).

- Inspired by [AGY Lab](https://github.com/Fanch-hui/agy-lab): put a local endpoint between the language server and Google, add entries to the model catalogue, and serve those entries' generation requests. No AGY Lab code is used.
- The two go about it differently. AGY Lab rebuilds and re-signs a copy of the app, and patches the language server and the UI. This project leaves the app alone: `CLOUD_CODE_URL` reroutes it, the entries' `apiProvider` keeps them clear of the 256K cap, a flag puts them on the Orchestrator's lists, and magpie serves the models. See [NOTICE.md](NOTICE.md).
- The plugin icon is Antigravity's logo, taken from the icons magpie ships (MIT); the logo itself is Google's.
- Antigravity, agy and Google Cloud Code are Google's products. This project is not affiliated with Google, with magpie's authors, or with AGY Lab.
