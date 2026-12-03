// Fonction Supabase Edge : envoie les rappels (réunions, cotisations manquantes).
// Déployée SANS vérification JWT ; protégée par le secret CRON_SECRET.
import { createClient } from 'npm:@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const CRON_SECRET = Deno.env.get('CRON_SECRET') ?? '';
const TZ = 'Africa/Bamako';

const sb = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

webpush.setVapidDetails(
  'mailto:contact@syllala.app',
  Deno.env.get('VAPID_PUBLIC_KEY')!,
  Deno.env.get('VAPID_PRIVATE_KEY')!
);

// Date au format AAAA-MM-JJ dans le fuseau de Bamako
function ymd(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function dayOfMonth(d: Date): number {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: TZ, day: 'numeric' }).format(d));
}
function hm(d: Date): string {
  return new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(d);
}

async function alreadySent(gid: string, kind: string, ref: string): Promise<boolean> {
  const { data } = await sb.from('reminders_sent').select('group_id').eq('group_id', gid).eq('kind', kind).eq('ref', ref).maybeSingle();
  return !!data;
}
async function markSent(gid: string, kind: string, ref: string) {
  await sb.from('reminders_sent').insert({ group_id: gid, kind, ref });
}

// Envoie une notification à tous les appareils abonnés (filtrés par rôle si besoin)
async function notify(gid: string, payload: { title: string; body: string; tag: string }, adminsOnly = false): Promise<number> {
  let userIds: string[] | null = null;
  if (adminsOnly) {
    const { data: admins } = await sb.from('group_members').select('user_id').eq('group_id', gid).in('role', ['owner', 'treasurer']);
    userIds = (admins ?? []).map(a => a.user_id);
    if (!userIds.length) return 0;
  }
  let query = sb.from('push_subscriptions').select('*').eq('group_id', gid);
  if (userIds) query = query.in('user_id', userIds);
  const { data: subs } = await query;
  let sent = 0;
  for (const s of subs ?? []) {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ ...payload, url: './index.html' }),
        { TTL: 60 * 60 * 12 }
      );
      sent++;
    } catch (err: any) {
      // Abonnement expiré ou révoqué : on le supprime
      if (err?.statusCode === 404 || err?.statusCode === 410) {
        await sb.from('push_subscriptions').delete().eq('id', s.id);
      }
    }
  }
  return sent;
}

Deno.serve(async (req) => {
  if (!CRON_SECRET || req.headers.get('x-cron-secret') !== CRON_SECRET) {
    return new Response('Accès refusé', { status: 403 });
  }

  const now = new Date();
  const today = ymd(now);
  const day = dayOfMonth(now);
  const monthKey = today.slice(0, 7);
  let total = 0;

  const { data: groups } = await sb.from('groups').select('*');
  for (const g of groups ?? []) {
    // 1. Réunions aujourd'hui et demain
    const from = new Date(`${today}T00:00:00+00:00`);
    const to = new Date(from.getTime() + 2 * 86400000);
    const { data: meetings } = await sb.from('meetings').select('*')
      .eq('group_id', g.id).gte('starts_at', from.toISOString()).lt('starts_at', to.toISOString());

    for (const m of meetings ?? []) {
      const when = new Date(m.starts_at);
      const isToday = ymd(when) === today;
      const kind = isToday ? 'meeting-today' : 'meeting-tomorrow';
      if (await alreadySent(g.id, kind, m.id)) continue;
      total += await notify(g.id, {
        title: `📅 ${m.title}`,
        body: `${isToday ? "Aujourd'hui" : 'Demain'} à ${hm(when)} · ${m.lieu}`,
        tag: 'meeting-' + m.id
      });
      await markSent(g.id, kind, m.id);
    }

    // 2. Cotisations non payées : le 1er et le 10 du mois
    if ((day === 1 || day === 10) && !(await alreadySent(g.id, 'unpaid', today))) {
      const { data: members } = await sb.from('members').select('id,name').eq('group_id', g.id);
      const { data: pays } = await sb.from('payments').select('member_id,amount')
        .eq('group_id', g.id).eq('type', 'mensuelle').eq('status', 'validated')
        .gte('date', monthKey + '-01').lte('date', monthKey + '-31');
      const paid = new Map<string, number>();
      for (const p of pays ?? []) paid.set(p.member_id, (paid.get(p.member_id) ?? 0) + Number(p.amount));
      const unpaid = (members ?? []).filter(m => (paid.get(m.id) ?? 0) < Number(g.monthly));

      if (unpaid.length) {
        const names = unpaid.slice(0, 5).map(m => m.name).join(', ') + (unpaid.length > 5 ? '…' : '');
        // Rappel pour tous les membres de la famille
        total += await notify(g.id, {
          title: '💰 Cotisation du mois',
          body: `${unpaid.length} membre(s) n'ont pas encore payé. Pensez à votre cotisation.`,
          tag: 'unpaid-' + today
        });
        // Détail pour les trésoriers
        total += await notify(g.id, {
          title: '⚠️ Cotisations manquantes',
          body: `${unpaid.length} en retard : ${names}`,
          tag: 'unpaid-admin-' + today
        }, true);
      }
      await markSent(g.id, 'unpaid', today);
    }
  }

  return Response.json({ ok: true, sent: total, date: today });
});
