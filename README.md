# GoXLR for SignalRGB

Makes a GoXLR or GoXLR Mini follow your SignalRGB effects. It sends colours to
[GoXLR Utility](https://github.com/GoXLR-on-Linux/goxlr-utility) over its local
HTTP API, so it needs no extra permissions or helper program.

Working on a full GoXLR with the SignalRGB Linux beta. The GoXLR Mini has only been
tested against a fake daemon.

## Install (Linux)

You need the SignalRGB Linux beta, and GoXLR Utility running with its web UI enabled
(the default). <http://127.0.0.1:14564> should open.

```bash
mkdir -p ~/Documents/WhirlwindFX/Plugins && cp GoXLR.js ~/Documents/WhirlwindFX/Plugins/
```

Restart SignalRGB. The mixer should appear as a device within a few seconds.

That folder comes from another Linux beta user's plugin, not from SignalRGB's docs.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| Lighting Mode | Canvas | Follow the effect, or force one colour |
| Color Layout | Zones | Zones lets effects sweep across the mixer. Single uses one averaged colour for all of it |
| Max Commands Per Second | 150 | Higher makes sweeps smoother. Lower it if mute buttons or faders feel slow to respond |
| Restore Profile Colors On Exit | on | Reload the saved profile's colours when SignalRGB stops |

## Good to know

- **Don't save your GoXLR profile while this is running.** The effect's colours would
  be saved into it. Unsaved colour changes are lost when colours are restored on exit.
- For a visible sweep, make the GoXLR wide on SignalRGB's Layouts page, roughly the shape
  of the real mixer. A thin strip gives almost one colour.
- Zones updates parts one at a time (25 on a full GoXLR), so very fast effects can still
  look slightly stepped.
- Single and Forced light faders only on one side of the slider; the other side is black.
  That is how GoXLR Utility's global colour works.
- Mute and effect buttons keep their "off" look. A button whose off style is Colour 2
  only follows the effect while it is on; set it to Dimmed in GoXLR Utility to change that.
  Forced and Single set every button to Dimmed, and faders to plain colour or meter.
- Using another port? Change `API_URL` at the top of `GoXLR.js`.

## Tests

Needs Node 22 or newer.

```bash
npm test
```

## License

Copyright (C) 2026 crashedpixels. Licensed under the [GNU GPL v3](LICENSE).
