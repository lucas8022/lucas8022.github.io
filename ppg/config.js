/*
 * config.js — Configuração padrão do site (opcional).
 *
 * Se você preencher aqui a URL e a chave "anon" (publishable) do seu projeto Supabase,
 * todos que abrirem o site já terão a nuvem configurada — só precisam fazer login.
 * A chave publishable é pública por natureza: a proteção dos dados vem do LOGIN + da lista de
 * membros da equipe (tabela lab_members) + políticas RLS (veja supabase/schema.sql).
 * NUNCA coloque aqui a chave "service_role" / secret.
 *
 * Também é possível deixar em branco e preencher pela aba "Configurações" do site
 * (fica salvo só naquele navegador).
 */
window.PPG_CONFIG = {
  // Projeto "ppg-monitor" (organização OxiApp - Protótipo, região São Paulo)
  supabaseUrl: 'https://cortezxokeazyynvefdw.supabase.co',
  supabaseAnonKey: 'sb_publishable_IBdveloCqWehAhnCPo-kbg_Rhie618a'   // chave publishable (pública por natureza)
};
