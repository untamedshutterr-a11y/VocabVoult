# VocabVault Local

You do not need to install anything else. Node is already installed on your Mac.

Simplest way:

1. Open Finder.
2. Open `/Users/sabyasachipanda/Codex_sabya/vocabvault-local`.
3. Double-click `start.command`.
4. Open `http://localhost:4321` in your browser.

Terminal way:

```bash
cd /Users/sabyasachipanda/Codex_sabya/vocabvault-local
node server.js
```

The app works without any API key using local fallbacks.

If you later get an Anthropic API key, run:

```bash
cd /Users/sabyasachipanda/Codex_sabya/vocabvault-local
export ANTHROPIC_API_KEY=your_real_key
node server.js
```

If you see `Port 4321 is already in use`, it means the app is already running. Just open `http://localhost:4321`.
