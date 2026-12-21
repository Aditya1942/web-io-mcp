# The Shared Browser is installed Google Chrome, started by the server and attached over CDP

Spawned Chats need the Shared Browser signed in to Google and able to get replies from Gemini. These failed:

- Bundled Chromium: Google refuses sign-in ("This browser or app may not be secure").
- Installed Chrome launched by Playwright (`channel: "chrome"`, automation flags hidden): sign-in works, but Gemini accepts a prompt and never replies (tested headed and headless, 3 minutes).
- Installed Chrome started by hand and attached over CDP, headless: Gemini also stalls. Headless Chrome's user agent says `HeadlessChrome`.

What works: the server starts installed Google Chrome as a plain process (`--remote-debugging-port=0`, the Browser Profile as `--user-data-dir`, `--use-mock-keychain`, and when headless a `--user-agent` copied from a normal Chrome of the same major version), reads the port Chrome picked from `DevToolsActivePort`, and attaches with `chromium.connectOverCDP`. Gemini replies in seconds, headless included. Launching Chrome with the normal user agent but through Playwright was not tested.

Sign-in is separate: `web-io-mcp --browser-login` opens the same Chrome and profile with nothing attached, because Google refuses sign-in in an automated browser.

## Consequences

- Google Chrome must be installed for Spawned Chats. Without it the Shared Browser falls back to bundled Chromium launched by Playwright; Browser Driving still works, Spawned Chats return an error.
- While the browser is open, Chrome's DevTools port listens on 127.0.0.1. Any local process running as this user can drive it with the Browser Profile's logins (such a process could already read the profile from disk).
- `--use-mock-keychain` is required: cookies are encrypted with it, so a Chrome started without it sees a signed-out profile.
- Google sign-in happens once, by hand, through `--browser-login`; the server never handles Google credentials.
- Chrome auto-updates independently of the pinned Playwright, so a Chrome update can break browser tools until Playwright is bumped.
- Google's automation detection is an arms race and seems to score sessions: the same setup worked, stalled, then worked again during testing. If Spawned Chats stall again (prompt sent, Stop button showing, no reply), start here: check the user agent first, then whether anything new is attached to the page.
