## v1.8.1

Clawd v1.8.1 is a security update. It fixes a problem that let a malicious theme read files on your computer. Please update, especially if you have ever imported a theme made by someone else. There are no new features.

### Security

- **Imported themes can no longer run scripts.** A specially made SVG in an imported theme could get past Clawd's checks and run a script in the pet window. That script could read any file your account can read, such as SSH keys or source code, and send it to another server. It could also replace the pet with other content. Details are in the [security advisory](https://github.com/rullerzhou-afk/clawd-on-desk/security/advisories/GHSA-h4w8-jpgh-8j9q).
- **Themes can only load their own files.** An image or style in a theme could point to another server, which told that server your IP address and when you used the theme. On Windows it could also point to a network share. Windows may then sign in with your account and expose a hash of your password. Clawd now only accepts files inside the theme's own folder.
- **A theme can no longer freeze Clawd** with a small, specially made SVG.

**Who is affected:** anyone who has used a theme made by someone else in v1.8.0 or earlier, on Windows, macOS or Linux. Built-in themes and the official themes you download in Settings → Theme are not affected. We have no reports of this being used.

### Upgrade Notes

- **You do not need to import your themes again.** Clawd cleans each one again the first time it loads after the update.
- **If you used a theme you do not trust,** delete it. The update stops the theme, but cannot undo anything it already read. Replace the SSH keys, API keys and other credentials stored on that computer.
- **Theme authors:** some rarely used SVG features are now removed. Refer to files by a relative path inside the theme, save SVG files as UTF-8, and avoid `image-set()`, `image()`, `src()` and XHTML elements. A `<style>` that uses one of those three functions loses all of its CSS, including animations. See the [theme guide](https://github.com/rullerzhou-afk/clawd-on-desk/blob/main/docs/guides/guide-theme-creation.md).

### Contributors

Thanks to first-time contributor @yyanyan1211, who reported these problems privately and wrote the first fix.

### Validation Status

Draft package checks have not been run yet. Results and untested items will be added here before v1.8.1 is published.
