# dmgbuild settings for the macOS release DMG.
# Tauri's bundle_dmg.sh lays out the window with Finder scripting, which it skips on CI, so
# the DMG layout is written here without Finder.
import os

app = defines["app"]
app_name = os.path.basename(app)

format = "UDZO"
files = [app]
symlinks = {"Applications": "/Applications"}
icon = defines.get("icon")

# Finder measures the origin from the bottom of the screen.
window_rect = ((200, 400), (660, 400))
default_view = "icon-view"
icon_size = 128
text_size = 13
show_status_bar = False
show_tab_view = False
show_toolbar = False
show_pathbar = False
show_sidebar = False
arrange_by = None
icon_locations = {app_name: (180, 170), "Applications": (480, 170)}
hide_extensions = [app_name]
