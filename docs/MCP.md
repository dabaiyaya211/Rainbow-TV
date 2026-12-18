# OpenDesign sign-in from MCP

The repository's `.mcp.json` starts `mcp/index.ts` over stdio. This process calls the local provider service directly, so Studio can be closed. For Streamable HTTP, start Studio and connect to `http://127.0.0.1:41730/mcp` on the default port. Both transports use the same provider code as `POST /api/account/login` and `GET /api/account/status?refresh=true`.

1. Call `opentv_doctor` with `{}`. If OpenDesign is signed out, follow `accountHint`. To use your own API key instead, open **Settings → Model Providers** (`/settings/providers`) in Studio. Keep credentials out of chat.
2. Call `opentv_account_login` with `{}` on the user's request. Show the returned `authUrl` to the user, who can open it in a browser on another device. Keep the MCP process running. Calling again in the same process reuses the pending login. An existing session returns `signedIn: true` without a link.
3. Call `opentv_account_status` with `{}` after confirmation. While `pending` is true, poll about every 2.5 seconds for up to three minutes. Stop on success or when the attempt ends. If still signed out, request a new link.

A typical status before confirmation looks like this.

```json
{"signedIn":false,"mode":"none","pending":true}
```

`signedIn` refers to OpenDesign. The mode is `none`, `byok` (an enabled provider has a key), `opendesign`, or `hybrid` (both). State checks refresh local credentials and never return the authorization URL. MCP waits up to 2.5 seconds for a usable link. A missing or rejected link ends the attempt so you can retry immediately. Pending browser confirmation expires after five minutes or when the server shuts down. Pending attempts belong to the process that started vela. Use that same MCP server for polling.

If HTTP cannot connect, start Studio or switch to stdio. If the local connector cannot supply a link, check the installation of `@powerformer/vela-cli` and network availability, then retry the login tool.
