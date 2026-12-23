-- Remove the retired TV pairing handshake and paired-device tokens.
-- Safe on projects where the old TV pairing migration was applied; a no-op
-- on projects created from the current migration set.
drop table if exists public.tv_pairing_challenges;
drop table if exists public.tv_device_tokens;
