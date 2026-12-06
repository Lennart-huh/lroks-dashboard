-- API-gebruik: elke aanroep van Claude via de edge function anthropic-proxy
-- komt hier in, met de tokens uit het antwoord van Anthropic. Het dashboard
-- rekent daar de kosten per dag mee uit (tabblad AI-kosten). Schrijven doet
-- alleen de edge function (service role); de app kan alleen lezen.
create table public.api_gebruik (
  id bigint generated always as identity primary key,
  tijd timestamptz not null default now(),
  model text not null,
  bron text,                         -- assistent | inkoop-pdf | offerte | aanvraag-eisen
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cache_schrijf integer not null default 0,
  cache_lees integer not null default 0,
  web_zoek integer not null default 0,
  status integer                     -- HTTP-status van Anthropic
);
create index api_gebruik_tijd on public.api_gebruik (tijd desc);

alter table public.api_gebruik enable row level security;
create policy eigenaar_lezen on public.api_gebruik for select to authenticated
  using (auth.uid() = '7257b449-c71c-4813-8541-f974acf0dda2'::uuid);
create policy eigenaar_met_code on public.api_gebruik as restrictive for all to authenticated
  using ((auth.uid() = '7257b449-c71c-4813-8541-f974acf0dda2'::uuid) and ((auth.jwt() ->> 'aal') = 'aal2'))
  with check ((auth.uid() = '7257b449-c71c-4813-8541-f974acf0dda2'::uuid) and ((auth.jwt() ->> 'aal') = 'aal2'));
revoke insert, update, delete, truncate on public.api_gebruik from anon, authenticated;
