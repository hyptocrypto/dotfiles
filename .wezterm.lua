local wezterm = require("wezterm")
local config = {}

-- Icons (p10k, lsd) come from the Nerd Font installed via Brewfile; the
-- built-in Symbols font is a last resort.
config.font = wezterm.font_with_fallback({
	{ family = "JetBrains Mono", weight = "Regular" },
	"JetBrainsMono Nerd Font",
	"Symbols Nerd Font Mono",
})
config.use_ime = false
config.freetype_load_target = "Light"
config.freetype_render_target = "HorizontalLcd"
config.foreground_text_hsb = { brightness = 0.9, saturation = 1.0, hue = 1.0 }
config.window_background_opacity = 0.9
config.macos_window_background_blur = 20
config.max_fps = 120
config.enable_tab_bar = false
config.enable_scroll_bar = false
config.unicode_version = 14
config.font_size = 15
config.color_scheme = "nord"
config.inactive_pane_hsb = {
	saturation = 0.8,
	brightness = 0.3,
}
config.window_padding = {
	left = 0,
	right = 0,
	top = 4,
	bottom = 0,
}
config.harfbuzz_features = {
	"liga=0", -- Disables standard ligatures
	"calt=0", -- Disables contextual alternates
}

-- Enhanced keyboard protocol: lets Pi (and other kitty-protocol-aware apps)
-- reliably distinguish modifier combos instead of falling back to legacy
-- xterm encoding.
config.enable_kitty_keyboard = true

-- Continuous-output tuning: AI agents like Pi stream large amounts of text
-- fullscreen. Default settings (3ms coalesce delay, 128KB parse buffer,
-- 50/sec line prefetch) were designed for occasional bursty output (compilers,
-- normal shells) and let backlog build up under sustained streaming, which can
-- delay/drop local key-table dispatch (e.g. Ctrl+P ActivateCopyMode) and make
-- scrollback feel sluggish. Smaller delay + bigger buffer + faster prefetch
-- keep the GUI thread responsive to input while a pane is actively producing
-- output.
config.mux_output_parser_coalesce_delay_ms = 1
config.mux_output_parser_buffer_size = 2 * 1024 * 1024
config.ratelimit_mux_line_prefetches_per_second = 500
config.keys = {

	-- disable default close-pane binding
	{ key = "c", mods = "LEADER", action = "DisableDefaultAssignment" },
	{ key = "p", mods = "CTRL", action = wezterm.action.ActivateCopyMode },

	-- Move to the next tab
	{
		key = "Escape",
		mods = "SHIFT",
		action = wezterm.action.ActivateTabRelative(1),
	},
	{
		key = "d",
		mods = "SUPER|SHIFT", -- Cmd+Shift+D (Mac) / Win+Shift+D (Windows) splits horizontally
		action = wezterm.action.SplitHorizontal({ domain = "CurrentPaneDomain" }),
	},
	{
		key = "d",
		mods = "SUPER", -- Cmd+Shift+S (Mac) / Win+Shift+S (Windows) splits vertically
		action = wezterm.action.SplitVertical({ domain = "CurrentPaneDomain" }),
	},

	{
		key = "h",
		mods = "CTRL|SHIFT",
		action = wezterm.action.ActivatePaneDirection("Left"),
	},
	{
		key = "j",
		mods = "CTRL|SHIFT",
		action = wezterm.action.ActivatePaneDirection("Down"),
	},
	{
		key = "k",
		mods = "CTRL|SHIFT",
		action = wezterm.action.ActivatePaneDirection("Up"),
	},
	{
		key = "l",
		mods = "CTRL|SHIFT",
		action = wezterm.action.ActivatePaneDirection("Right"),
	},
	-- Close the current pane, or close the tab if it's the last pane
	{
		key = "w",
		mods = "SUPER",
		action = wezterm.action_callback(function(window, pane)
			local tab = window:active_tab()
			if #tab:panes() > 1 then
				window:perform_action(wezterm.action.CloseCurrentPane({ confirm = false }), pane)
			else
				window:perform_action(wezterm.action.CloseCurrentTab({ confirm = false }), pane)
			end
		end),
	},
}

-- global counter used to "debounce" hide timers
wezterm.GLOBAL = wezterm.GLOBAL or {}
wezterm.GLOBAL._tabbar_hide_seq = wezterm.GLOBAL._tabbar_hide_seq or 0

local function show_tab_bar_temporarily(window, seconds)
	seconds = seconds or 1.0

	-- bump sequence; only the latest timer will be allowed to hide the tab bar
	wezterm.GLOBAL._tabbar_hide_seq = wezterm.GLOBAL._tabbar_hide_seq + 1
	local my_seq = wezterm.GLOBAL._tabbar_hide_seq

	local overrides = window:get_config_overrides() or {}
	if overrides.enable_tab_bar ~= true then
		overrides.enable_tab_bar = true
		window:set_config_overrides(overrides)
	end

	wezterm.time.call_after(seconds, function()
		-- if another keypress happened since we scheduled, do nothing
		if wezterm.GLOBAL._tabbar_hide_seq ~= my_seq then
			return
		end
		local o = window:get_config_overrides() or {}
		o.enable_tab_bar = false
		window:set_config_overrides(o)
	end)
end

config.keys = config.keys or {}

-- Your Shift+Escape cycles to next tab AND shows tab bar briefly
table.insert(config.keys, {
	key = "Escape",
	mods = "SHIFT",
	action = wezterm.action_callback(function(window, pane)
		show_tab_bar_temporarily(window, 2.0)
		window:perform_action(wezterm.action.ActivateTabRelative(1), pane)
	end),
})

return config
