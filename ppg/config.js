/*
 * config.js — Configuração padrão do site (opcional).
 *
 * Se você preencher aqui a URL e a chave "anon" (publishable) do seu projeto Supabase,
 * todos que abrirem o site já terão a nuvem configurada — só precisam fazer login.
 * A chave anon é pública por natureza: a proteção dos dados vem do LOGIN + políticas RLS
 * (veja supabase/schema.sql). NUNCA coloque aqui a chave "service_role".
 *
 * Também é possível deixar em branco e preencher pela aba "Configurações" do site
 * (fica salvo só naquele navegador).
 */
window.PPG_CONFIG = {
  supabaseUrl: '',      // ex.: 'https://abcdefghijk.supabase.co'
  supabaseAnonKey: ''   // ex.: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9....'  ou  'sb_publishable_...'
};
