# Ok Obsidian Plugin Attachments

A separate Obsidian plugin for attachments that should **not** be copied to the vault or synced by LiveSync. Images received through paste/drop are left to Obsidian or an installed image plugin. Paste/drag files or use the file picker command. While the upload runs you see an editor decoration, not text saved to the note. The completed upload becomes a normal HTTPS Markdown link. A device that only downloads files does not need the plugin.

| Backend | Upload | Download |
| --- | --- | --- |
| tus / tusd | Standard tus 1.0; resumes by offset | Server's upload URL by default, or a static read gateway mapping the same upload ID. For default direct tusd download, the server must enable it. |
| WebDAV (e.g. Nextcloud / SFTPGo) | PUT to a temporary name, check length, publish with MOVE. Plain PUT restarts on interruption. | WebDAV route or a separate read gateway mapping its relative files. |
| Dufs | PUT then bounded PATCH requests; validates offset and publishes with MOVE | Direct authenticated route or separate read gateway. Dufs MOVE requires upload and delete features server-side; block HTTP DELETE at the gateway when clients do not need it. |

Use the service's upload URL (including /files/ for tus) and optionally a different read base URL. The browser must be able to authenticate at the download endpoint independently: Markdown hyperlinks cannot send plugin credentials. A typical setup is a Cloudflare **Service Auth** application on the upload hostname and an **Allow** application on the download hostname. Configure the service-token Client ID and Client Secret as paired fields, with optional separate Basic or Bearer credentials. Credentials are only sent in upload HTTP headers, not written to Markdown. Redirects are rejected. Settings are stored locally in the plugin's data.json; never commit it or enable settings sync for it.

Desktop does not rely on CORS. A mobile uploader needs the upload origin to allow the actual Obsidian webview origin and required methods/headers (including unauthenticated preflight, but authenticated real requests). For mobile uploads use the file picker if the OS clipboard doesn't hand Obsidian a File. A failed upload can be retried while the app stays open; retry state is not persisted across app restarts. An interrupted transfer can leave a private staged file for administrative cleanup. No file ever needs to be saved under the vault. An upload that finishes after switching notes appends a link to the original note (never the newly opened note). Generic WebDAV/Dufs check size, not SHA-256.

## Download-only clients

On iPhone, tap the Markdown link and authenticate in the browser if prompted. There is no vault attachment cache. A copy you explicitly download belongs to the browser/Files download folder, not the vault.

## Tower example

`deploy/tower` is a two-container Compose setup: upstream tusd and Nginx. Storage is a normal directory with `YYYY/MM/id/filename`, and staging lives separately outside the public share. Set TUNNEL_NETWORK for the private ingress Docker network and adjust host paths before deployment. Expose 8081 through a service-auth-only ingress and 8082 through a browser-auth read-only ingress. Require Access JWT validation at the tunnel and do not publish these ports to the LAN. Back up the published directory outside the server, preserving relative paths. For this setup enable **Tower 配套配置** and set the download base to /d/. The hook validates SHA-256 and size before publishing; the plugin independently checks the ready endpoint before writing the link. Limit is 1 GiB per attachment in this example; its Web Crypto hash calculation currently reads the file into memory, so size-bounded desktop uploads are recommended.

## Install, test, release

Install the three release assets in `.obsidian/plugins/ok-obsidian-plugin-attachments/`, enable the community plugin, and enter your provider settings. Run `npm ci`, `npm test` and `npm run build` locally. A push to main triggers GitHub Actions and publishes a release for a new manifest version, with the packaged assets attached.
