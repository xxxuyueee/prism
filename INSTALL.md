# Install Prism v0.4.2

1. Remove the previous Prism extension in TypingMind Settings → Extensions.
2. Install this pinned script URL:

```text
https://cdn.jsdelivr.net/gh/xxxuyueee/prism@79e544389af9dab0c796b02938478747f34dc6c5/prism-v0.4.2.js
```

3. Restart TypingMind completely and send a normal Claude message. Open the translucent glass Prism wordmark near the upper-right, then Cost. Version 0.3.2 finalizes the user-approved wireframe and script wordmark. The five-character wordmark font subset is embedded locally, derived from Allura under the SIL Open Font License 1.1 (full license in the script). No extra font request is needed. The daily cost ledger and observer remain unchanged. v0.3.3 reads only the computed font-family of known TypingMind UI elements to follow the existing Folio typography (when available), with a local serif fallback. No added font downloads or color changes; the Inspector clear-records button is red and right-aligned. Code previews stay monospace.

Cost is independent of TypingMind's own fee counter and conversations. It groups captured requests by their UTC start date, resets the displayed today total at 00:00 UTC, and retains previous dates. IndexedDB stores encrypted entries containing numeric usage and estimated USD amounts grouped by UTC date, model and pricing version. No server, chat modifications, key/header capture, or additional API calls. Data is device/browser-origin local; clearing site data can erase the ledger. Storage failures are marked. Inspector clearing doesn't reset the cost ledger. Prices are a standard Anthropic direct API snapshot (2026-12-24); unknown rates, incomplete responses and special billing are excluded; missing cache TTL splits yield a range. No tax, third-party charges or account-level billing reconciliation. AWS Bedrock and background requests are not covered.

v0.4.2: selected UI descriptions restored; temporary preview is a small underlined link, off by default. Ledger schema upgrades to v2 and uses AES-256-GCM with a browser-generated non-extractable key stored in IndexedDB. Existing numeric ledger records are migrated, deleting the old plaintext records after encrypted writes succeed. If a loaded key is available but IndexedDB writes fail, the fallback contains ciphertext only. If no key is available, new entries remain in RAM. Same-origin scripts with access to the key can decrypt the ledger; no external server or key export. Older Prism versions do not read the upgraded ledger. Copy diagnostic includes storage phase/error and unsaved count.

v0.4.0: drag the badge freely (tap to open/close), with a local normalized position saved to localStorage. It clamps the badge and panel to the visual viewport and chooses an above/below position. The panel header uses the embedded wordmark font. Cost shows a playful fixed USD comparison, not real retail pricing or a change to the billing formula. Milestones shows separate Chinese Han-character and Latin/digit word-run counts from the most recent visible user/assistant request text plus the current observed visible response, or per-Inspector request. No conversation text is saved; only numeric counters are retained in memory. It excludes structured system, tool, thinking, and media blocks; client-injected plain text or omitted/truncated histories can't be fully distinguished. It is not a per-chat durable historical total.

Inspector and Tokens remain available; optional five-minute RAM-only request previews can still contain sensitive text and are never included in diagnostic copy.

37 synthetic Node tests pass, including encryption, migration, restart, unavailable-key handling, encrypted fallback, tampering, drag geometry, text counting and cost analogies. Actual Safari/PWA IndexedDB and UI still need device verification; the local Chromium executable was unavailable. v0.1.2 foreground capture was confirmed on iPhone PWA by the user.

Previous version (before encrypted ledger upgrade):
https://cdn.jsdelivr.net/gh/xxxuyueee/prism@ab591fa16642effd2901d47b9cdcd95618abf600/prism-v0.4.1.js

Earlier version:
https://cdn.jsdelivr.net/gh/xxxuyueee/prism@73addd3160b0f4c20e08af31dc5e04a734961e53/prism-v0.4.0.js

Earlier version:
https://cdn.jsdelivr.net/gh/xxxuyueee/prism@f7614ca65a29fb12ef8659d14a4321a96ef048cd/prism-v0.3.3.js

Previous visual version:
https://cdn.jsdelivr.net/gh/xxxuyueee/prism@01873f294fa4f1f97eda872cdb37e2d9587e3cac/prism-v0.3.2.js

Earlier visual version:
https://cdn.jsdelivr.net/gh/xxxuyueee/prism@2e25870f9af97de6b6234d4cca1dad8584724268/prism-v0.3.1.js

Previous Cost version:
https://cdn.jsdelivr.net/gh/xxxuyueee/prism@42e6c9cb9c8c8a36a614f99dca911a86c62feb93/prism-v0.3.0.js

Previous Inspector version:
https://cdn.jsdelivr.net/gh/xxxuyueee/prism@402eeedd16f78753ef3232fd9cd233f5cb0217cd/prism-v0.2.0.js

If needed, uninstall and restart. Safe Mode: https://www.typingmind.com/?safe_mode=1.
