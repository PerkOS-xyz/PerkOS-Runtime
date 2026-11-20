# PerkOS app supervisor for Linux

These scripts use a systemd user service, a logind graphical session and tmux.
Install Node.js and the checkout's npm dependencies first. The systemd user
manager needs the graphical session's environment (such as `WAYLAND_DISPLAY`
or `DISPLAY`) and a `PATH` that contains npm and tmux.

From the checkout you want to run:

```sh
install -Dm755 scripts/linux/perkos-app-supervisor ~/.local/bin/perkos-app-supervisor
install -Dm755 scripts/linux/perkos-app-start ~/.local/bin/perkos-app-start
install -Dm644 scripts/linux/perkos-app.service ~/.config/systemd/user/perkos-app.service
mkdir -p ~/.config/perkos-app
printf 'PERKOS_APP_DIR="%s"\n' "$PWD" > ~/.config/perkos-app/supervisor.env
systemctl --user daemon-reload
systemctl --user enable perkos-app.service
```

The service starts with `graphical-session.target` at login. To start supervising
the current graphical session, run `systemctl --user start perkos-app.service`.
Run `~/.local/bin/perkos-app-start` to request a start. The supervisor checks
every 10 seconds and removes the note after reading it.

The supervisor starts `npm run dev` in a tmux session named `perkos-app` on the
first check of a graphical session younger than three minutes. After that it
starts the app on request or when `running.json` exists without a live
`runtime.pid` owner. The app clears the marker on clean quit and before an update
relaunch.

Set overrides in `~/.config/perkos-app/supervisor.env` and restart the service
after editing it.

| Variable | Default |
| --- | --- |
| `PERKOS_APP_DIR` | `~/PerkOS-Runtime` |
| `PERKOS_DATA_DIR` | `~/.config/PerkOS Bot/data` |
| `PERKOS_START_NOTE` | `~/.cache/perkos-app-start` |
| `PERKOS_TMUX_SOCKET` | `perkos-app` |
| `PERKOS_SESSION_ID` | The user's display session from logind |

Use absolute paths in the environment file. If you override the note path,
export the same `PERKOS_START_NOTE` when invoking `perkos-app-start`. Use
`tmux -L perkos-app attach -t perkos-app` to inspect the app's output, substituting
your socket name if you changed it.
