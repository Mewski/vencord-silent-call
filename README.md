# vencord-silent-call

A [Vencord](https://vencord.dev) userplugin that starts Group DM (and optional 1-on-1 DM) calls without ringing everyone. Members can still see and join the call; they just don't get buzzed.

## Features

- **Silent Group DM calls**: starting a call drops Discord's automatic `POST /channels/{id}/call/ring` request while keeping the call active and joinable.
- **Ring picker**: right-click the **Start Voice Call** or **Start Video Call** button in a Group DM to pick specific friends to ring, start without ringing anyone, or ring everyone for that call.
- **Manual rings untouched**: clicking **Ring to Call** on a specific person still rings them normally.
- **Quick toggles**: chat bar phone icon in Group DMs (and DMs when enabled), right-click toggle on Group DMs in the sidebar, `/silentcall` slash command, and VencordToolbox action.

## How it works

When you start a private call, Discord sends a separate `POST /channels/{id}/call/ring` request through `RestAPI.post`. The plugin tracks call-start events (`VOICE_CHANNEL_SELECT` and call button clicks) and only intercepts that automatic ring within a 15-second window:

- If silent mode is on and the channel is in scope, the request is dropped and resolved as `204 No Content` so Discord's client does not hang or surface an error.
- If you used the right-click picker to choose specific friends, the request body's `recipients` list is narrowed to those users.
- Any request already naming specific `recipients` (manual **Ring to Call**) passes straight through.

## Installing

Vencord compiles plugins at build time, so userplugins require a local Vencord build.

1. Clone [Vencord](https://github.com/Vendicated/Vencord) and install dependencies:

   ```sh
   git clone https://github.com/Vendicated/Vencord
   cd Vencord
   pnpm install --frozen-lockfile
   ```

2. Copy the `silentCall` folder from this repository into `Vencord/src/userplugins/silentCall` (create `src/userplugins` if it does not exist).

3. Build Vencord:

   ```sh
   pnpm build
   ```

4. **Vesktop**: open **Vesktop Settings → Open Developer Settings → Vencord Location**, choose `Vencord/dist`, and restart Vesktop. On Flatpak, grant read access first:

   ```sh
   flatpak override --user dev.vencord.Vesktop --filesystem="/path/to/Vencord:ro"
   ```

5. Enable **SilentCall** in **Vencord → Plugins**.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| **Is Enabled** | On | Master silent call toggle (also controlled by the chat bar icon, Group DM context menu, and `/silentcall`). |
| **Silence Group Calls** | On | Don't ring members when starting a Group DM call. |
| **Silence DM Calls** | Off | Don't ring the other person when starting a 1-on-1 DM call. |
| **Show Icon** | On | Show the toggle button in the chat bar. |
| **Debug Logs** | Off | Log ring decisions to DevTools console under `SilentCall`. |

## Tests

```sh
npm test
```

## License

MIT. See [LICENSE](LICENSE).
