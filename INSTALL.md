# Install Prism Probe v0.1.0

Prism is an experimental local-first read-only API observer for TypingMind. This version measures foreground requests to the official Anthropic Messages endpoint. It is not a complete API inspector and does not implement Bedrock capture yet.

## TypingMind (including iPhone PWA)

1. Open Settings → Extensions (under Advanced Settings).
2. Add this pinned script URL:

```text
https://cdn.jsdelivr.net/gh/xxxuyueee/prism@4814d7ec704495cdcddb5dd18c978a6bcec1d261/prism-probe-v0.1.0.js
```

3. Install and restart the app. A Prism button should appear in the lower right.
4. Send an ordinary Claude message using your existing settings, then open Prism. Compare usage with the provider response when available. A missing record means the transport may not be observed, not zero tokens.
5. Pause or uninstall from Prism; for permanent removal, remove the extension in TypingMind Settings and restart. If the app fails, use TypingMind safe mode at https://www.typingmind.com/?safe_mode=1 to remove the extension.

## Privacy and scope

This version sends no extra requests, does not read API headers or credentials, does not retain conversation or thinking text, and saves only limited metrics in memory. It observes the original consumer's response reader instead of independently draining the response. It records only the official Anthropic /v1/messages route; proxy, worker, SDK-specific transport and suspended-app coverage are unverified. Request bodies that are inaccessible are marked unknown rather than inspected through alternate mechanisms. No data is uploaded to GitHub by the extension. A normal chat request may incur the usual provider cost.

Ten local Node tests passed. Real TypingMind, Safari and iPhone PWA compatibility, and CDN delivery to the device, still need verification. Do not repeatedly send paid requests if the probe shows no data.

Pinned script SHA-256: `e38bac1c25e20de92eba139aeaff014fac8fce2d65af8b902655ffd5455ea4da`.
