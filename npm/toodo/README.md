# @dubusoft/toodo

Installs [Toodo](https://github.com/Dubusoft/toodo), a task tracker that keeps the dependencies between tasks and the memory of the work: notes, decisions, references, and status history, served as a web app from your machine.

## Install

The recommended install is the Toodo install script:

```sh
curl -fsSL https://toodo.dev/install.sh | bash
```

On Windows, in Windows PowerShell or PowerShell 7:

```powershell
irm https://toodo.dev/install.ps1 | iex
```

This package is a compatibility launcher of the same release for existing npm installs, and it keeps working:

```sh
npx @dubusoft/toodo init
```

or `npm i -g @dubusoft/toodo && toodo init`. The package is a launcher: it downloads the Toodo release of its version for your platform from GitHub, checks it against the SHA-256 the package was published with, and runs it. `toodo init` installs it to `~/.local/lib/toodo`, starts it on `0.0.0.0:47616` (every interface; `--listen 127.0.0.1:47616` keeps it to this machine) as a systemd user service (Linux) or a launchd agent (macOS), and prints the web app URL, the setup code another device sets the fresh server up with, and the file that holds the web access token. `toodo update` updates it: it installs the newest version of this package's channel with `npm install -g` and runs that version's `toodo init`; the data stays. With Dori set up, it runs `dori update`, which does that install and init when a newer version exists and then, newer or not, migrates Dori's config and upgrades its runners. To move an npm install onto the install script, run the script, then `npm uninstall -g @dubusoft/toodo`; the layout and data stay the same.

Supported: Linux x86_64 and aarch64 (glibc or musl), macOS x86_64 and arm64. `toodo init` also sets up Dori, Toodo's executor and part of every install, with omo and hc from their own installers (it needs git).

`toodo status`, `toodo stop`, `toodo start`, `toodo restart`, and `toodo update` control the server. `toodo uninstall` stops it, removes what `toodo init` installed, signs the machine out of toodo.dev, and removes a Dori runner installed on it and the runners its Dori installed on other machines, keeping the data; `--purge` deletes the data and Dori's state too, after asking. Then `npm uninstall -g @dubusoft/toodo` removes the command. On a server with no screen, `toodo remote connect` turns on remote access through toodo.dev from the terminal: it prints the approval link and code and waits until the relay is online. `toodo password` sets a server password that signs a new browser in over HTTPS from another machine, without running the sign-in command on the server. See [docs/server.md](https://github.com/Dubusoft/toodo/blob/main/docs/server.md) and, coming from 1.x, the [2.0.0 release notes](https://github.com/Dubusoft/toodo/blob/main/docs/releases/v2.0.0.md).
