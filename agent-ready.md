# Set up GateFox for the human

You are an AI agent helping a person set up GateFox. First identify whether they want a single Mac setup, a second Mac connected to an existing host, or a health check. Guide them through the matching path and explain choices that affect their accounts or apps.

Never ask the person to paste passwords, OAuth codes, API keys, account tokens, or client tokens into chat. Let them approve provider sign-in in the official browser flow. Have them enter API keys directly in GateFox's connection form. Keep client tokens in owner-only files on the devices that need them.

## 1. Decide which path

| Goal | Path |
| --- | --- |
| Set up one Apple silicon Mac and connect providers | Install GateFox.app, then use its connection wizard. This Mac holds the accounts and serves the models. |
| Connect a second Mac to an existing GateFox host | Install the client on the second Mac and follow the SSH tunnel steps in section 3. Accounts stay on the host. |
| Check an existing setup | Run `gatefox doctor` on the Mac with the issue. It checks the configuration, accounts, service, tunnel, and Codex registration. |

## 2. Install and launch GateFox

The app is the simplest first setup. On the Mac, open [the GateFox setup page](https://gatefox.dev/#setup), download the latest Mac app, unzip it, move GateFox to Applications, and open it. The app is notarized and includes its runtime. Its setup wizard guides the person through choosing a provider, signing in, selecting models, and choosing **Set up once** to start the background service and register models with Codex. After first registration, quit Codex normally and reopen it once.

If the person prefers the command line, use the release installer documented in the README. These commands download the latest published Apple silicon archive and verify its checksum before installation:

```sh
VERSION=$(gh release view -R edihasaj/gatefox --json tagName -q .tagName | sed 's/^v//')
gh release download "v$VERSION" -R edihasaj/gatefox \
  --pattern '*macos-arm64.tar.gz' --pattern SHA256SUMS
shasum -a 256 --ignore-missing -c SHA256SUMS
tar -xzf "gatefox-$VERSION-macos-arm64.tar.gz"
"./gatefox-$VERSION-macos-arm64/install"
```

Run the installer from a new, empty download folder. It needs no administrator access. Continue with the provider and client setup below.

## 3. Connect providers and client apps

In GateFox.app, choose **Add connection**, select the provider, sign in through its official flow, and select models. The wizard reports missing provider prerequisites. Claude and Copilot subscription connections need their official CLIs. API keys belong in GateFox's secure connection form; do not put them in chat or command-line arguments.

For a command-line setup, use the verified commands for the providers the person selected. Each `login` opens the provider's own sign-in flow; the person completes and approves it in the browser.

```sh
gatefox init
gatefox login claude
gatefox discover claude --load
gatefox service install
gatefox desktop register
gatefox doctor
```

For a Codex account, the verified commands are `gatefox login codex` and `gatefox discover codex --load`. After `gatefox desktop register`, quit and reopen the Codex app once so its model picker refreshes.

If the person wants the Claude app (Claude Desktop), set **Developer → Configure Third-Party Inference…** to provider **Gateway**, base URL `http://127.0.0.1:3457`, and configuration name `GateFox`. Apply it, quit the Claude app, then run:

```sh
gatefox claude-desktop configure --direct --native-model-metadata --apply
```

For Claude Code, follow [the verified Messages setup guide](https://gatefox.dev/messages.html). For the Claude app, see [the direct gateway guide](https://gatefox.dev/claude-desktop-direct.html). Use those guides for any additional client-specific settings.

### Connect a second Mac

Keep provider accounts on the existing host. On the second Mac, first install GateFox as above, then use the existing password-free SSH target for the host in place of `you@main-mac`:

```sh
umask 077; mkdir -p ~/.local/state/gatefox-client
ssh you@main-mac 'gatefox token' > ~/.local/state/gatefox-client/client-token
gatefox setup --client --port 3459 --token-file ~/.local/state/gatefox-client/client-token
gatefox tunnel install --tunnel-id main --host you@main-mac --port 3459 --remote-port 3457
gatefox desktop register && gatefox doctor
```

The token is written directly to a private local file; never print it or send it in chat. It unlocks the accounts on the host, so keep it on the person's own devices. The host must stay awake and reachable. See [the complete multi-Mac guide](https://gatefox.dev/remote.html).

## 4. Verify and smoke test

Run `gatefox doctor` on the host or client. Follow the reported checks for configuration, provider sign-in, service, tunnel, and desktop registration. If initial Codex registration just completed, quit and reopen Codex once before checking its model picker.

For an end-to-end check, ask the person to select a GateFox model in their client and send a short prompt. Confirm the answer returns. A request to an API provider may use that provider's credits, so let the person choose the model and start the smoke test.

## 5. Read next

- [GateFox setup and daily-use guide](https://gatefox.dev)
- [GitHub releases](https://github.com/edihasaj/gatefox/releases)
- [All GateFox documentation](https://gatefox.dev/reference.html)
