# vidlint (vendored)

- Upstream: https://github.com/ai2922/vidlint (MIT, see LICENSE)
- Version: 0.1.0, commit 219871459abb624984041186b6772f302038955b (2026-10-02)
- Vendored: `src/` unmodified except `src/mcp/` removed (MCP server not needed).
- Zero npm dependencies; requires ffmpeg + ffprobe on PATH (or VIDLINT_FFMPEG / VIDLINT_FFPROBE).
- Do not edit in place; re-vendor from upstream and update this file.
