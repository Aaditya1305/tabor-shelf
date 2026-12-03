# Saving to the shelf

Two clients for your own saves: a Helium browser extension and an iOS shortcut for the iPhone share sheet. Both call `POST {base}/v1/save` with your owner key, so your saves land `kept`. `{base}` is the shelf's address with its path, if it has one: `https://<host>/shelf` on your server (saves go to `https://<host>/shelf/v1/save`, the health check to `https://<host>/shelf/v1/health`), `http://localhost:8787` for a local shelf served from the root.

## Helium extension

1. In Helium, open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and pick the folder `clients/helium-extension` in this repo.
3. Pin **Save to Tabor** to the toolbar (the puzzle-piece menu).
4. Open its **Options** (right-click the icon → Options):
   - **Shelf address:** `http://localhost:8787` while the shelf runs on this machine; your server address, path included: `https://<host>/shelf`. A trailing slash is dropped.
   - **Key:** paste the owner key once. It stays in the browser's extension storage and is only ever sent to that address. The field stays empty afterwards; type a new key to replace it.
   - **"For" handles:** the chips the popup offers.
   - Click **Save settings** and allow access to that address when Helium asks. The permission names the host only (`https://<host>/*`: match patterns carry no path), and that one host is the only site the extension can reach.
5. Click **Test connection**. It should say the shelf answers, with its version. It saves nothing.
6. Test with one save: open any web page and press **Alt+Shift+S**. The icon shows `…`, then `✓`. Press it again on the same page: `=` (already on your shelf). Open the shelf page and the item is at the top.

What the badge means: `✓` saved, `=` already on your shelf, `!` orange: couldn't reach the shelf (or the key was refused), saved locally and retried (the next successful save sends it at once, otherwise within 30 minutes) until it goes; `!` red: the shelf refused it (the popup says why). A number on the icon is how many saves are waiting.

Ways to save:

- **Alt+Shift+S** saves the page you're on, with any selected text as your note. Change the key at `chrome://extensions/shortcuts`.
- **The toolbar icon** opens the popup: the page, a note (prefilled with the selection), "for" chips and Save. Enter saves, Shift+Enter starts a new line, Esc closes. On a browser page (`chrome://`, a file, the new tab) the note can be saved as an idea instead.
- **Right-click a link → Save link to Tabor** saves that link, not the page.
- **Right-click a selection → Save selection to Tabor** saves the page with the selection as the note.

Browser pages, local files and extension pages are never sent. The extension needs no CORS entry on the server: Helium lets an extension reach a host it has been granted.

After pulling a new version, click the reload arrow on the extension's card in `chrome://extensions`.

## iPhone

See [ios-shortcut/README.md](ios-shortcut/README.md): build the "Save to Tabor" shortcut once, then share a reel, a TikTok or a page to it.
