# Pico Bay

[![Platform: Cross-Platform](https://img.shields.io/badge/platform-Cross--Platform-006400.svg)](#quick-start)
[![Version 0.9.72](https://img.shields.io/badge/version-0.9.72-blue.svg)](https://github.com/ctrlpi/pico-bay/tags)
[![Node 20+](https://img.shields.io/badge/node-20%2B-blue.svg)](https://nodejs.org/)
[![Protocol: MCP](https://img.shields.io/badge/protocol-MCP-006400.svg)](#mcp-server)
[![Tools: 14](https://img.shields.io/badge/tools-14-006400.svg)](#mcp-tools)
[![License: MIT](https://img.shields.io/badge/license-MIT-188038.svg)](https://github.com/ctrlpi/pico-bay/blob/main/LICENSE)
![Status: Beta](https://img.shields.io/badge/status-Beta-red.svg)
[![Build Status](https://github.com/ctrlpi/pico-bay/actions/workflows/ci.yml/badge.svg)](https://github.com/ctrlpi/pico-bay/actions)

`pico-bay` is an **App** and **MCP Server** for managing Raspberry Pi Pico and ESP32 boards with MicroPython and CircuitPython over USB. It runs with Node.js built-in modules and needs no browser extension or runtime npm dependencies.

## Quick start

Requires Node.js 20 or newer.

```sh
npx pico-bay
```

Your browser will open automatically! If it doesn't, head to [http://localhost:7426](http://localhost:7426). On a Raspberry Pi, open `http://PI_HOST_ADDR:7426` from another device on the same network, replacing `PI_HOST_ADDR` with the Pi's IP address or hostname.

From source: `git clone https://github.com/ctrlpi/pico-bay.git`, then `npm start` in the folder.

Port `7426` spells **`PICO`** on a phone keypad, a nod to the T9 years and flip-phone era.

## Devices

- Supports Raspberry Pi Pico and ESP32 boards with MicroPython or CircuitPython, including Pico, Pico W, Pico 2, Pico 2 W, ESP32, ESP32-S2, ESP32-C3, ESP32-C6, and ESP32-S3, and ctrlPi agents over the network.
- Detects multiple connected boards and follows USB hot-plug events.
- Detects MicroPython or CircuitPython automatically, including whether its filesystem is read-only or writable.
- Detects RP2040 and RP2350 BOOTSEL mode and installs the latest MicroPython firmware for the selected Pico model.
- Detects Espressif ROM download mode over USB serial, shows the detected chip details, and installs the latest generic MicroPython firmware on supported ESP32 chips.
- Shows Flash and RAM usage for each board.
- Supports soft reset, hard reset, Ctrl-C interruption, and filesystem cleanup.

## Files

- Browses the complete filesystem as a searchable, collapsible tree.
- Shows file sizes and modification times when the board provides them.
- Creates, renames, moves, uploads, downloads, and recursively deletes files and folders.
- Opens text files with Python and JSON highlighting.
- **Edit** (or a click in the open file's code) switches to the editor; **Save** writes the file to the board.
- Renders a safe Markdown preview without executing embedded HTML.
- Detects binary files and offers them for download instead of displaying them as text.
- Downloads and restores the complete filesystem as a standard ZIP archive.

## Run and console

- Runs any Python file as `__main__` without replacing `main.py`.
- Streams program and boot output to a live console.
- Accepts console input and can interrupt a running program with Ctrl-C.
- Runs a file with arguments: the ▾ next to Run remembers them per board and file.
- Keeps a console per board: switching boards shows each one's own output.

## Build with AI

Ask the **ctrlPi assistant** in the panel under the editor for code, fixes and explanations. Answers come from ctrlPi.com, and know the open board: its model, firmware, WiFi, the ctrlPi API pins in use and its file list.

- **Approve first:** nothing is sent to ctrlPi.com until you approve it once.
- **Writes files:** an answer can write or change files on the board. **Review** shows each change before it is saved; **Auto** saves it at once.
- **Acts on the board:** an answer can read a file, run one and read its output, rename or delete files (a delete always asks first), and follow up with the results.
- **Fix this:** after a failed run, sends the console output to find and fix the error.
- **Explain this code:** explains the open file.
- A few free requests come with each installation; **Sign in with Google** for more.
- **Folder view:** a folder opens with the assistant card, storage by type, and its `README.md` (or tips when it has none).

## ctrlPi agents

Open a [ctrlPi agent](https://github.com/ctrlpi/pi-gpio-api) (Raspberry Pi, Pico W, Pico 2 W or ESP32) as one more device, over the LAN with no USB: choose **Connect a ctrlPi agent** in the "..." menu.

- Lists the agents in `~/.ctrlpi/agents-config.json`, and **Scan the LAN** finds more.
- Opens the agent's `scripts/` folder: edit, save, rename, delete, download as a ZIP, restore, and **Run** with arguments.
- Asks for the agent's API key when needed, and offers **Change key** while it is still the default.
- An agent that does not answer shows as a red pill; click it to try again. One that refuses its key shows pink; click it to enter the new key.
- An agent whose IP changed is found again on the LAN by name.
- **Restart agent** and **Reboot** in the "..." menu.

## ctrlPi cloud

- **Connect ctrlPi cloud** in the "..." menu adds a ctrlPi pill with your files on ctrlPi.com (grey while signed out; click it to sign in).
- **Create ctrlPi key** saves your key as `ctrlpi.key` on the open board (in `scripts/` when the ctrlPi API is installed), where a program uses it to email you or add a line to a ctrlPi cloud file. **Regenerate** stops the old key everywhere.

## MCP server

pico-bay includes a dependency-free [Model Context Protocol](https://modelcontextprotocol.io/) server, enabled by default on Raspberry Pi hosts. On macOS and other non-Pi hosts, enable MCP in the user interface or with `--mcp stdio` or `--mcp http`.

### Claude Desktop and Claude Code

In Claude Desktop, open **Plugins** in the sidebar, choose **Add > Add marketplace** and enter:

```
ctrlpi/claude-plugins
```

The marketplace appears as `ctrlpi`; install `pico-bay` from it. The plugin runs pico-bay over stdio, with no web interface until you ask Claude to open it.

In Claude Code, run `/plugin marketplace add ctrlpi/claude-plugins`, then `/plugin install pico-bay@ctrlpi`.

### MCP tools

| Tool | Purpose |
| --- | --- |
| `pico_boards_list` | List connected boards, stable board IDs, firmware details, and capabilities. |
| `pico_files_list` | List the board filesystem and report Flash and RAM usage. |
| `pico_file_read` | Read a text or binary file using UTF-8 or base64. |
| `pico_file_write` | Create or overwrite a UTF-8 or base64 file, up to 8 MB decoded. |
| `pico_directory_create` | Create a directory. |
| `pico_path_rename` | Rename or move a file or directory. |
| `pico_path_delete` | Permanently delete a file or recursively delete a directory. |
| `pico_python_run` | Run a file as `__main__` or execute Python code and return its output. |
| `pico_board_interrupt` | Send Ctrl-C to interrupt a running program. |
| `pico_board_reset` | Soft-reset a board or request a supported hard reset. |
| `pico_board_bootloader` | Put a board into BOOTSEL or ESP32 download mode for `pico_install`. |
| `pico_ctrlpi_install` | Install or update the ctrlPi API agent on a Pico W, Pico 2 W, ESP32, ESP32-S3, ESP32-C3 or ESP32-C6. |
| `pico_ui` | Open the web UI in the browser, or return its address when pico-bay runs on another computer. `action: "stop"` stops it. |
| `pico_install` | Check and install MicroPython on a Pico in BOOTSEL mode or a supported ESP32 in DOWNLOAD mode. |

Call `pico_boards_list` first, then pass its `board_id` to board-specific tools. ZIP backup/restore, live console streaming, and **Delete all files** are intentionally not exposed through MCP.

### Install & run on a Raspberry Pi or another machine

Start it there:

```sh
npx pico-bay
```

A Raspberry Pi serves MCP on the network by default; on another computer, add `--mcp http --host 0.0.0.0`.

On the desktop, install `ctrlpi-remote` from the `ctrlpi/claude-plugins` marketplace, or add [ctrlpi-remote](https://github.com/ctrlpi/ctrlpi-remote) to any MCP client:

```json
{
  "mcpServers": {
    "pico-bay-remote": { "command": "npx", "args": ["-y", "ctrlpi-remote", "pico-bay"] }
  }
}
```

ctrlpi-remote finds pico-bay on your network and claims its key the first time. Nothing else to set.

To keep it running, use PM2 or a similar process manager.

```sh
pm2 start npx --name pico-bay -- -y pico-bay && pm2 save
```

> **Key, no TLS:** `/mcp` accepts only the claimed key, and the first caller to connect with a key of its own claims it, so claim it right after you start the server. The key is saved in `~/.ctrlpi/pico-bay-config.json` on the remote machine (delete `mcp.api_key` there to reset). The web interface has no key: disable it with `--ui off`, so nothing answers without the key. Plain HTTP: trusted networks only.

The server supports MCP revision `2026-07-28` and the legacy initialize flow through `2025-03-26`. It uses plain JSON responses rather than SSE because it does not send server-initiated messages.

You can also use it with [mcp-remote](https://github.com/geelen/mcp-remote) from any client that only speaks stdio: `npx -y mcp-remote http://<host>:7426/mcp --allow-http --header "Api-Key:<your-mcp-key>"`. Unlike ctrlpi-remote, it does not find the server or claim its key for you.

## Installing the ctrlPi API

On a board running MicroPython, **Install ctrlPi API** in the top-right menu turns it into a ctrlPi agent:

| Board | Agent | Files downloaded from GitHub |
|---|---|---|
| Pico W, Pico 2 W | [`pico-gpio-api`](https://github.com/ctrlpi/pico-gpio-api) | `app.mpy`, `upgrader.mpy`, `main.py` |
| ESP32, ESP32-S3, ESP32-C3, ESP32-C6 | [`esp32-gpio-api`](https://github.com/ctrlpi/esp32-gpio-api) | `app.mpy`, `boot.py`, `upgrader.mpy`, `main.py` |

`app.mpy` is the agent, precompiled, `upgrader.mpy` runs its over-the-air `/upgrade`, and `main.py` loads one of them. Fill in the WiFi SSID and password, and optionally an API key and an agent name; pico-bay downloads the latest files, checks them, writes them (`main.py` last) together with `config.json`, `wifi.txt` and a sample `scripts/cpu-temp.py` sensor for that board, and resets it. The menu item is greyed out on other boards (a Pico without WiFi, or CircuitPython).

On a board that already runs the agent, the form is filled in from its current files, and its existing settings (pins, sensors, bridges) are kept: only the key and name are replaced, and an existing `cpu-temp.py` is left alone. A blank name keeps the agent's own default, `pico-<serial4>` or `esp32-<serial4>`. A blank API key keeps the board's own key, or uses the default `your-secret-key` on a board without one: that key is public, so change it before relying on the agent.

## Installing MicroPython in BOOTSEL mode

On a Pico running MicroPython or CircuitPython, select **Reboot to BOOTSEL** from the top-right menu and confirm. To enter manually, disconnect the board, hold its **BOOTSEL** button, and reconnect USB while continuing to hold it. Keep holding for 3 seconds, then release. pico-bay shows the RP2040 or RP2350 boot device as a red pill. Select it and choose if this is a W model (with Wi-Fi) or not, as it is not autodetectable. To cancel before installing firmware, unplug USB and plug it back in without holding any buttons.

pico-bay confirms the operation, downloads the latest matching MicroPython UF2 from [micropython.org](https://micropython.org/download/), validates it, and copies it to the boot volume. The screen reports the download, validation, installation, and reboot stages. Keep the board connected during installation. It reboots automatically and then appears as a normal MicroPython device.

## ESP32 download mode

Select **Enter download mode…** from the top-right menu and confirm. For manual entry, hold **BOOT/IO0**, press and release **RESET / EN**, and keep holding **BOOT/IO0** for 3 seconds, then release. Alternatively, unplug USB and hold **BOOT/IO0**. Plug the USB cable back in while continuing to hold **BOOT/IO0**. Keep holding for 3 seconds, then release. Click **Scan** in pico-bay, then select the red **DOWNLOAD** pill to see the detected chip and security details. To cancel before installing firmware, unplug USB and plug it back in without holding any buttons.

Select **Install MicroPython** to download, validate, install, and verify the latest official generic build. **Erase and initialize storage** is selected by default and runs after firmware verification, before reboot; uncheck it to preserve existing files. The screen shows each stage and the write progress percentage. Installation uses the ESP32 ROM without extra dependencies and is disabled when the chip is unsupported, unidentified, or protected by flash security.

## Requirements

- Node.js 20 or newer.
- macOS, Windows, Linux or Raspberry Pi OS.
- A USB-connected Raspberry Pi Pico or ESP32 board running MicroPython or CircuitPython, or a supported board in bootloader mode.
- Permission to open the board's serial device.
- On Windows, the .NET Framework v4 C# compiler (`csc.exe`) is required to build the serial helper automatically at startup.
- For ESP32 on Windows, the appropriate serial driver installed (see [Troubleshooting](#no-board-appears)).
- For ESP32 resets and download mode on macOS and Linux, Perl or Python 3 (standard library only), which drives the DTR and RTS lines.

## Options

```text
pico-bay [--port PORT] [--host ADDRESS] [--allow-host NAME] [--hold MILLISECONDS] [--no-open] [--ui on|off] [--mcp off|http|stdio] [--config PATH] [--help] [--version]
```

<table width="100%">
  <thead>
    <tr>
      <th width="20%">Option</th>
      <th width="20%">Environment</th>
      <th width="13%">Default</th>
      <th width="47%">Purpose</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td width="20%"><code>--port</code></td>
      <td width="20%"><code>PICO_PORT</code></td>
      <td width="13%"><code>7426</code></td>
      <td width="47%">Web server port. When the default is busy on a desktop, one of the next 3 is used.</td>
    </tr>
    <tr>
      <td width="20%"><code>--host</code></td>
      <td width="20%"><code>PICO_HOST</code></td>
      <td width="13%">Automatic</td>
      <td width="47%"><code>127.0.0.1</code> normally; <code>0.0.0.0</code> on a Raspberry Pi host.</td>
    </tr>
    <tr>
      <td width="20%"><code>--allow-host</code></td>
      <td width="20%"><code>PICO_ALLOW_HOSTS</code></td>
      <td width="13%">-</td>
      <td width="47%">Extra host name to accept, such as <code>pi4.lan</code>. Repeat the flag, or separate names with commas. IP addresses, <code>localhost</code> and the machine's own name always work.</td>
    </tr>
    <tr>
      <td width="20%"><code>--hold</code></td>
      <td width="20%"><code>PICO_HOLD_MS</code></td>
      <td width="13%"><code>900</code></td>
      <td width="47%">Idle time before releasing and soft-resetting the board.</td>
    </tr>
    <tr>
      <td width="20%"><code>--no-open</code></td>
      <td width="20%"><code>PICO_NO_OPEN</code></td>
      <td width="13%"><code>false</code></td>
      <td width="47%">Do not automatically open the default browser on start. Browsers are never opened automatically on Raspberry Pi hosts.</td>
    </tr>
    <tr>
      <td width="20%"><code>--ui on|off</code></td>
      <td width="20%"><code>PICO_UI</code></td>
      <td width="13%"><code>on</code></td>
      <td width="47%">Serve the web interface and its API. <code>off</code> serves only HTTP MCP (with its key), <code>/hello</code> and <code>/remote-config</code>, and <code>pico_ui</code> refuses.</td>
    </tr>
    <tr>
      <td width="20%"><code>--mcp off|http|stdio</code></td>
      <td width="20%"><code>PICO_MCP</code></td>
      <td width="13%"><code>http</code> on a Pi, else <code>off</code></td>
      <td width="47%">MCP transport: <code>http</code> adds Streamable HTTP MCP at <code>/mcp</code>, <code>stdio</code> runs only the stdio transport (no web interface). With neither <code>--ui</code> nor <code>--mcp</code> given, an MCP client that starts pico-bay is detected automatically and gets stdio.</td>
    </tr>
    <tr>
      <td width="20%"><code>--config</code></td>
      <td width="20%">-</td>
      <td width="13%"><code>~/.ctrlpi</code></td>
      <td width="47%">The folder for <code>pico-bay-config.json</code> (the MCP key), or the key file's own <code>.json</code> path.</td>
    </tr>
    <tr>
      <td width="20%"><code>--help</code></td>
      <td width="20%">-</td>
      <td width="13%">-</td>
      <td width="47%">Show command-line help.</td>
    </tr>
    <tr>
      <td width="20%"><code>--version</code></td>
      <td width="20%">-</td>
      <td width="13%">-</td>
      <td width="47%">Show the installed version.</td>
    </tr>
  </tbody>
</table>

No environment variables are required: each one in the table is an optional alternative to its flag.
Command-line values take precedence over environment variables.
Boolean environment variables accept `true` or `false`, and `1` or `0`.

## Running on a Raspberry Pi

On Linux, pico-bay checks `/proc/device-tree/model`. When the host is a Raspberry Pi, it listens on `0.0.0.0` by default so another computer on the same network can open it. It does not try to launch a browser on the Pi itself, and Streamable HTTP MCP is enabled at `/mcp` by default. Start with `--mcp off` to disable MCP while keeping the web interface available.

Several USB-connected boards may require a powered USB hub and a reliable Raspberry Pi power supply. MicroPython usually uses slightly less power because it exposes only serial; CircuitPython also exposes storage and HID. After an undervoltage event, pico-bay warns that USB may have stopped; fix the power issue and reboot the Pi.

Raspberry Pi OS Lite and other headless installations commonly detect CircuitPython USB storage without mounting it. When `udisksctl` is available, pico-bay automatically mounts unmounted VFAT partitions labeled `CIRCUITPY` as the current user, then matches each volume to its board through `boot_out.txt`. If mounting is unavailable or denied, it falls back to serial access.

BOOTSEL storage may also be detected without being mounted. pico-bay attempts to mount it with `udisksctl`; if Raspberry Pi OS requires permission, the installation screen shows the command to run on the Pi and a Proceed button to retry afterward.

Only expose pico-bay on a trusted network. It has no login and can modify or erase files on connected boards.

## Board access

pico-bay uses the firmware's raw REPL for serial operations. A serial file or board operation briefly interrupts the running program, performs the requested work, and then soft-resets the board so its normal program resumes. Related operations share a short session controlled by `--hold`; use `--hold 0` to release the board after every operation. Toolbar file execution and interactive console commands are available with either firmware.

Reads, writes, uploads, and downloads are binary-safe.

For CircuitPython, pico-bay matches each `CIRCUITPY` volume by hardware UID. It uses the mounted volume for faster file access when available and serial otherwise. The UI shows read-only only when neither route can write.

When pico-bay stops, it attempts to reset any open board so it is not left halted. Files written to Flash remain after reset; in-memory state does not.

## Backups

Download ZIP creates a standard archive of all board files. Restore recreates its files and folders, overwrites matching paths, and leaves other board files untouched. Keep a separate copy of important files before restoring or using **Delete all files**.

## Security

pico-bay can run code, overwrite files, reset a board, and erase its filesystem. It is intended for a trusted local workstation.

- The server listens on `127.0.0.1` by default, or `0.0.0.0` when the host is a Raspberry Pi.
- Requests must be addressed to an IP address, `localhost`, the machine's own name (or `<name>.local`), or a name given with `--allow-host`. Any other name gets `403`, which blocks DNS rebinding: a web page cannot point its own domain at your machine and drive pico-bay through it.
- State-changing requests require the expected HTTP method and same-origin access.
- Device paths reject invalid or traversing path segments.
- The app has no authentication, TLS, authorization, or multi-user isolation.
- Build with AI sends ctrlPi.com the question, the conversation so far, the open file, the board line and file list, and console output for Fix this. Other files are sent only when an answer reads them. Agent API keys never leave this machine.

Do not expose it to an untrusted network.

## Troubleshooting

### No board appears

- For file access, confirm that the board is running MicroPython or CircuitPython. Supported bootloader modes appear as red device pills instead.
- Use a USB data cable and check that its serial device appears under `/dev` on macOS/Linux or **Ports (COM & LPT)** in Windows Device Manager.
- On Linux, check serial permissions, commonly provided by the `dialout` group.
- On Windows, if your ESP32 board is not detected at all, you may be missing its serial driver. Many ESP32 boards use a CP210x USB to UART bridge. Download the [CP210x Universal Windows Driver](https://www.silabs.com/developers/usb-to-uart-bridge-vcp-drivers) and extract the ZIP. Open **Device Manager**, find the unrecognized device (often under "Other devices"), right-click it, select **Update driver** → **Browse my computer for drivers**, and select the extracted folder.
- Close Thonny, `mpremote`, screen, and other programs that may own the serial port.
- For identification or installation failures, check the Pico Bay terminal for the underlying error.

### BOOTSEL does not appear

On Linux, check `lsusb`, `lsblk -p -o NAME,LABEL,FSTYPE,MOUNTPOINT`, and `sudo dmesg | tail -60`. USB enumeration errors must be resolved before mounting can work; try another data cable or USB port and check the Pi's power supply. An unmounted `RPI-RP2` or `RP2350` volume should still appear in Pico Bay.

### A command times out

- Startup code may be keeping the board busy or disabling interrupts.
- Increase `--hold` when repeated operations collide with a slow `main.py` startup.
- Disconnect and reconnect the board to recover an unknown raw-REPL state.

### The program restarts after file access

This is expected. Raw-REPL access interrupts the program, and pico-bay resets the board afterward so `main.py` can resume.

## Tests

Run the test suite with:

```bash
npm test
```

The test suite covers parsing, ZIP handling, device discovery, HTTP and MCP APIs, and mocked firmware installation. The optional hardware section reports every discovered board, skipping bootloader devices and failing unidentified devices. Other boards continue testing: MicroPython and writable CircuitPython receive temporary file/folder write-read-delete checks; read-only CircuitPython receives capability and console checks. With no devices found, the hardware section is skipped.

## Known limits

- Filesystem operations temporarily stop the running application.
- Uploads are limited to 8 MB; ZIP restore supports Store or Deflate with up to 512 files and 16 MB decompressed.

## Related projects

- **[`pi-gpio-api`](https://github.com/ctrlpi/pi-gpio-api)**: Raspberry Pi GPIO REST server that reads inputs and drives outputs (and named sensors) over an HTTP API.
- **[`pico-gpio-api`](https://github.com/ctrlpi/pico-gpio-api)**: Raspberry Pi Pico W port of the GPIO REST server, with the same endpoints, wire format, and auth.
- **[`esp32-gpio-api`](https://github.com/ctrlpi/esp32-gpio-api)**: ESP32 port of the GPIO REST server for MicroPython, with the same endpoints, wire format, and auth.
- **[`ctrlpi-mcp`](https://github.com/ctrlpi/ctrlpi-mcp)**: MCP server that exposes GPIO control as tools for AI agents (e.g. Claude), executing them over the agents' REST API.
- **[`homebridge-ctrlpi`](https://github.com/ctrlpi/homebridge-ctrlpi)**: A Homebridge plugin that brings Raspberry Pi, Pico W, and ESP32 GPIO into Apple Home, by driving one or more GPIO agents over their REST API.
- **`ctrlpi-matter`** *(coming soon)*: Matter bridge that exposes GPIO pins and sensors to any Matter platform (Apple Home, Google Home, Alexa, Home Assistant), driven over the agents' REST API.
- **[`ctrlpi-cli`](https://github.com/ctrlpi/ctrlpi-cli)**: Command-line interface for interacting with ctrlPi agents, with shared agent configuration.
- **[`ctrlpi-lab`](https://github.com/ctrlpi/ctrlpi-lab)**: A local browser dashboard for your ctrlPi setup. Test GPIO and sensor endpoints, watch webhook events, and tail agent logs.
- **[`pi-bay`](https://github.com/ctrlpi/pi-bay)**: A local web app and MCP server for Raspberry Pi boards over the network. Edit files, open a remote terminal, and manage your Pi remotely.

## License

[MIT](https://github.com/ctrlpi/pico-bay/blob/main/LICENSE)
