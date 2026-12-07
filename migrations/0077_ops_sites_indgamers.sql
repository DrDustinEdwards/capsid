-- Ind[ie] Gamers went live on 2026-12-07: https://indgamers.com, its own Worker (indgamers), /health with its sha.
-- INSERT OR IGNORE keeps any row already there, so a Portal edit is kept and applying the file twice changes nothing.

INSERT OR IGNORE INTO ops_sites (namespace, name, origin, health_path, platform, script, self_probe) VALUES
  ('indgamers', 'Ind[ie] Gamers', 'https://indgamers.com', '/health', 'cloudflare', NULL, 0);
