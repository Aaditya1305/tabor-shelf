# Save to Tabor: the iPhone shortcut

A Shortcuts shortcut in the share sheet that saves what you share to the shelf with your owner key. It installs from one file; building it by hand from the steps under **Build it** is the fallback.

## Install (one tap)

`Save to Tabor.plist` here is the shortcut, unsigned and with no key in it. `build-shortcut.ts` writes it (`node --experimental-strip-types --no-warnings clients/ios-shortcut/build-shortcut.ts`), and `test/clients-shortcut.test.ts` checks the two stay the same.

1. **On the Mac**, sign it (iOS opens only signed shortcut files):
   `mkdir -p ~/.cache/tabor-release && cp "Save to Tabor.plist" ~/.cache/tabor-release/save-to-tabor.shortcut && plutil -convert binary1 ~/.cache/tabor-release/save-to-tabor.shortcut && shortcuts sign --mode anyone --input ~/.cache/tabor-release/save-to-tabor.shortcut --output "Save to Tabor.shortcut"`
   `shortcuts sign` refuses the XML plist as committed ("isn't in the correct format"); it signs once the plist is binary (verified after converting to binary).
   The signed file carries no key either, but keep it out of git all the same: it is a build product.
2. **Get it to the iPhone** (AirDrop, or Files/iCloud Drive) and tap it. Shortcuts shows the actions; tap **Add Shortcut**.
3. It asks two questions while adding:
   - **The shelf's address**: replace the placeholder with your own HTTPS shelf address (no trailing slash; see the next section).
   - **Paste your Tabor key**: paste the owner key. It goes into this shortcut on this phone and nowhere else. Never share the shortcut once it holds the key.
4. Run **Test it** below. If the install refuses the file or an action shows as unknown, build it by hand from **Build it**; nothing else changes.

## Before you start: reaching the shelf from the phone

The phone has to reach the shelf's address. There are two ways, and this doc sets up neither:

- **Your server:** an HTTPS address reachable from your phone. Include any base path: `https://<host>/shelf`.
- **Local mode over Tailscale:** the shelf running on the PC (`pnpm start`), with the PC and the iPhone on the same tailnet. The address is the PC's MagicDNS name or its `100.x.y.z` address and the port, for example `http://shelf.example.com:8787`. Tailscale encrypts the link, so plain http is acceptable there and nowhere else. It works only while the PC is awake and the shelf is running.

## Build it (fallback, about five minutes)

In the Shortcuts app, tap **+** and name the shortcut **Save to Tabor**. Add these actions in order (search for each by its name). There is no If, no Get URLs from Input and no Get Dictionary Value: the shelf finds the link in what you share and answers a line ready to show (APP-34).

1. **Shortcut details** (the ⓘ button or the shortcut's name at the top): turn on **Show in Share Sheet**. Under **Receive**, tap the input types and leave only **URLs** and **Text** (turn **Safari web pages** off: Safari shares the page's URL too, and that is what this sends). Set **If there's no input** to **Stop and Respond**.
2. **Text**: type the shelf's address with no trailing slash, path included when it has one: `https://<host>/shelf` on your server, or `http://shelf.example.com:8787` for a shelf served from the root.
3. **Text**: paste the owner key, once. The key lives only in this shortcut on this phone. Never share the shortcut (sharing it shares the key) and never put it in a screenshot.
4. **Ask for Input**: type **Text**, prompt `Add a line (optional)`, no default answer. Its result is `Provided Input`; Done with it empty means no note.
5. **Get Contents of URL**:
   - URL: the first `Text` (the address from step 2), then type `/v1/save?reply=text` after it. `reply=text` makes the shelf answer only its line, as plain text.
   - Tap **Show More**. Method **POST**.
   - Headers: `Authorization` = `Bearer ` (with the space) followed by the second `Text` (the key from step 3); `Content-Type` = `application/json`.
   - Request Body **JSON**, two Text fields: `text` = `Shortcut Input`, `note` = `Provided Input`.
6. **Show Notification** with `Contents of URL` as its text. The shelf answers `Saved to your shelf`, `Already on your shelf`, or `Couldn't save: …` with the reason (a wrong key reads `Couldn't save: the key was not accepted`).

What he shares goes as text: a shared URL is its address, and a caption or note with a link in it is sent whole. The shelf saves the first http(s) link in it, cleaned like any link (Instagram's `igsh`, `utm_*`) and deduped, and keeps the rest of the text out; his typed line is the note. Text with no link is saved as an idea.

When the shelf can't be reached at all (no network, the PC asleep in local mode), Get Contents of URL stops the shortcut with an error alert. The phone keeps no retry queue: the reel or page is still in its app, so share it again later. Nothing half-saves.

**Plain values in the file.** On iOS 27 a parameter stored as a plain string imported empty twice (the If's comparison text) and stopped the run with "Please choose a value for each parameter". Every text field here is now written as a text token (the form the URL, the headers, the JSON body and the notification use, all of which imported fine), the Ask prompt included. The plain values left are the two Text actions the import questions fill, the Ask type (Text), the method (POST), the body type (JSON) and the actions' UUIDs; `KNOWN_SAFE_PLAIN` in `build-shortcut.ts` says why each is safe, and the test holds the file to that list. Not yet seen on a phone: whether the Ask prompt imports as written. If it shows empty, the run should still go on (the prompt is a label, and an empty one asks with no title); type `Add a line (optional)` back into it if you want the label.

## How a reel or a TikTok arrives

- **Instagram:** a reel's Share → **Share to…** (or the share-sheet row) → Save to Tabor. It arrives as a URL like `https://www.instagram.com/reel/<code>/?igsh=<token>`. The shelf drops `igsh` and the `www.`, and keys the item on the reel's code, so the same reel shared from a post link (`/p/<code>/`) or a profile is still one item.
- **TikTok:** Share → **More** (or **Share to**) → Save to Tabor. It usually arrives as a short link, `https://vm.tiktok.com/<code>/` (sometimes `https://www.tiktok.com/t/<code>/`). The shelf follows the redirect to the video and keys it on the video's id, so a short link and the full `tiktok.com/@user/video/<id>` URL are the same item.
- The shortcut sends what the app gave it, as text. Finding the link, cleaning and resolving are the shelf's job (spec part 6), so no step here edits a URL.
- A shared caption with a link in it: the shelf takes the first link. Text with no link becomes an idea.

## Test it (60 seconds)

1. Open a web page in Safari → Share → **Save to Tabor**. Type a line at the prompt (or tap Done with it empty). A notification says **Saved to your shelf**.
2. Share the same page again. It says **Already on your shelf**.
3. In Instagram, share any reel to Save to Tabor. **Saved to your shelf**. Share it again: **Already on your shelf**.
4. In TikTok, share any video the same way. **Saved**, then **Already on your shelf** the second time.
5. Open the shelf page: the page, the reel and the TikTok are at the top, each once, with your lines as notes.
6. If step 1 shows an error alert instead: check the address in the first Text (https, the `/shelf` path if the server has one, no trailing slash) and that the phone reaches it (open `<address>/v1/health` in Safari; it should show `"ok":true`). A notification saying `Couldn't save: the key was not accepted` means the key in the second Text is wrong.
