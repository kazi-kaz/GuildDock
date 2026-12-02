# GuildDock

An [Equicord](https://github.com/Equicord/Equicord) userplugin that turns Discord's server list into a dock that magnifies under the mouse, like the macOS Dock. It can sit along the bottom of the screen or down the left side in place of the normal server column.

![GuildDock along the bottom](assets/bottom.png)

<img src="assets/left.png" alt="GuildDock on the left" width="150" align="right">

## What it does

- **Magnification.** Servers near the mouse grow and their neighbours ease aside, and the shelf stretches to fit. When you move off the dock, everything shrinks back in place.
- **Names.** The name of the server under the mouse appears above it (at the bottom) or beside it (on the left).
- **Clicking** a server opens it in the channel you were last in. **Right-click** brings up Discord's usual server menu.
- **Folders** show a 2x2 preview of the servers inside. Click a folder to slide its servers out in the dock, and click it again to close it.
- **Drag to rearrange.** Press on a server or folder and pull: it follows the mouse while the others open a gap where it'll land. Drop a server on a closed folder to put it inside, between an open folder's servers to place it there, or past the folder's divider to take it out. Dragging near either end of a long dock scrolls it. Press Esc, or let go away from the dock, to cancel. The new order is saved to your Discord settings, the same as rearranging in Discord's own list, so it syncs to your other devices. (Making a new folder by dropping one server on another isn't supported.)
- **Unread markers:** dots under the icons at the bottom, Discord-style pills on the left. They're dim for unread servers and bright for the one you're in, with red badges for mentions.
- **More servers than fit:** the DM button and its divider stay pinned, and the servers scroll beneath them. The mouse wheel moves one server per notch, and a trackpad settles on the nearest server, so the top of the list always lines up the same way.
- **Auto-hide** (optional): the dock tucks away and slides out when your mouse touches that edge of the screen.
- **Theme colors:** if you use the [Midnight](https://github.com/refact0r/midnight-discord) theme, the dock takes its colors and DM icon from it. Without Midnight, it falls back to a dark plum look.

All the motion is GPU animation on the dock's own elements; it never animates anything of Discord's. In testing it held 60 fps even with the CPU slowed 4x.

<br clear="right">

## Install

1. Build Equicord from source if you don't already (see the [Equicord repo](https://github.com/Equicord/Equicord) for how).
2. Clone this repo into Equicord's `src/userplugins` folder:
   ```sh
   cd Equicord/src/userplugins
   git clone https://github.com/kazi-kaz/GuildDock
   ```
3. Rebuild (`pnpm build`, or `pnpm build --dev`), restart Discord, and enable **GuildDock** in Settings → Plugins.

## Settings

| Setting | What it does | Default |
| --- | --- | --- |
| Where the dock sits | Bottom of the screen, or the left side in place of the server column | Bottom |
| Hide the normal server column | Hides Discord's own server list while the dock is on | On |
| Auto-hide | Keeps the dock hidden until the mouse touches its edge of the screen. When off, Discord is resized to make room for the dock | Off |
| Icon size | Icon size in px | 44 |
| Magnification | How big the server under the mouse gets | 1.75× |
| Reach | How far the magnification spreads to neighbouring servers | 80 px |
| Follow | How closely the magnification follows the mouse (1 = floaty, 5 = tight) | 4 |
| Longest the dock gets | Maximum length, as a % of the window; with more servers than fit, scroll over it | 85% |
| Names | Show the name of the server under the mouse | On |
| Dots | Unread and current-server markers, plus mention badges | On |

## Notes

- If you also use GuildCoverflow, turn it off while GuildDock is on, since both take over the server list.
- The dock adds its page changes (hiding the column, making room for the dock) as its own style block instead of classes on the page. Discord rewrites the page's classes whenever its window gains or loses focus, which would otherwise undo them.
