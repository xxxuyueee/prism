# Install Prism Inspector v0.2.0

Local-first, experimental read-only API observatory for TypingMind. Official Anthropic Messages foreground requests only.

1. Remove the old Prism extension in TypingMind Settings → Extensions.
2. Add the following pinned script URL:

```text
https://cdn.jsdelivr.net/gh/xxxuyueee/prism@402eeedd16f78753ef3232fd9cd233f5cb0217cd/prism-v0.2.0.js
```

3. Install, restart the app, and send a normal Claude message. Open the Prism button near the upper-right side of the screen.
4. Tap a captured request. Overview shows usage and timing, Request shows system/message/tool metadata and parameters, and Compare compares observed sizes and parameters. Tokens aggregates completed in-memory records.
5. For temporary request body inspection, enable “临时正文 · 5 min”, send a new request, open its Request tab. Selected sections are bounded, automatically scrubbed previews. They still may include private information. At most the last three preview records are kept for the five-minute window, in RAM only; turning the feature off, pausing, clearing or uninstalling deletes previews. Diagnostic copy never includes the previews.

No extra model calls, no API credential/header capture, no persistent data, no tool execution. Directly observed token usage differs from character sizes; precise per-tool attribution needs a future counting experiment. The probe does not capture provider-internal prompts. Bedrock, background mode, and other transports are not supported in this version.

v0.1.2 foreground capture was confirmed in the iPhone PWA by the user. v0.2.0 retained that transport and passed 19 local automated tests, but the new UI needs device verification. Incomplete rows are explicitly marked. The statistics cover only retained complete requests, not the provider account bill.

If needed, uninstall via Settings and restart. Safe Mode: https://www.typingmind.com/?safe_mode=1.

Previous capture-only version remains available at:

https://cdn.jsdelivr.net/gh/xxxuyueee/prism@a9cd7b07eb5c84881e18393cea11b0c07d022f58/prism-probe-v0.1.2.js
