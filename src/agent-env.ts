import {buildTools, type IntentSpec} from './lib/conversation-manager/manager';

export type VoiceChannel = 'browser' | 'phone';
const unknown = 'غير متحقق';
const inactive = 'غير مفعّل';
const configured = 'مُعدّ، غير متحقق';
export function limitedEnvironment() {
  return {limited:true, disabled:new Map<VoiceChannel, Set<string>>(), calendar:null as string|null,
    calendarVerified:false, zoho: {crm:unknown, desk:unknown, bookings:unknown, billing:unknown} };
}

export async function loadVoiceEnvironment(db:D1Database, tenant:string) {
  // Authorization must fail closed. Optional integration discovery must not
  // remove all authorized tools when a separate migration or query fails.
  const [policy, calendar, zoho] = await Promise.allSettled([
    Promise.resolve().then(()=>db.prepare('SELECT channel,tool_name FROM tenant_tools WHERE tenant_slug=? AND enabled=0').bind(tenant).all<{channel:VoiceChannel;tool_name:string}>()),
    Promise.resolve().then(()=>db.prepare('SELECT provider FROM calendar_integrations WHERE tenant_slug=? AND enabled=1').bind(tenant).first<{provider:string}>()),
    Promise.resolve().then(()=>db.prepare(`SELECT i.service, EXISTS(SELECT 1 FROM zoho_exports e WHERE e.tenant_slug=i.tenant_slug
      AND e.service=i.service AND e.connection_revision=i.revision AND e.status='confirmed'
      AND length(trim(e.external_id))>0 AND e.updated_at>=unixepoch()-3600) AS recent_receipt
      FROM zoho_integrations i WHERE i.tenant_slug=? AND i.enabled=1 AND i.service IN ('crm','desk','bookings','billing')`)
      .bind(tenant).all<{service:'crm'|'desk'|'bookings'|'billing';recent_receipt:number}>())
  ]);
  const env=limitedEnvironment();
  if (policy.status==='fulfilled') {
    env.limited=false;
    for (const row of policy.value.results) {
      const names=env.disabled.get(row.channel) ?? new Set<string>();
      names.add(row.tool_name);env.disabled.set(row.channel,names);
    }
  } else console.warn('voice_tool_policy_unavailable');
  if (calendar.status==='fulfilled') {
    env.calendarVerified=true;env.calendar=calendar.value?.provider ?? null;
  } else console.warn('voice_calendar_discovery_unavailable');
  if (zoho.status==='fulfilled') {
    env.zoho={crm:inactive,desk:inactive,bookings:inactive,billing:inactive};
    for (const item of zoho.value.results) {
      if (Object.hasOwn(env.zoho,item.service)) env.zoho[item.service]=item.recent_receipt ? 'متاح حسب إيصال حديث لنفس الربط' : configured;
    }
  } else console.warn('voice_zoho_discovery_unavailable');
  return env;
}

export function voiceTools(env:ReturnType<typeof limitedEnvironment>, channel:VoiceChannel, intents:IntentSpec[], transfer:boolean) {
  return buildTools(intents).filter(tool => {
    if (env.limited) return false;
    if (env.disabled.get(channel)?.has(tool.name)) return false;
    if (tool.name === 'perform_action') return channel === 'browser' && intents.some(intent=>intent.action);
    // The secure form exists only on display channels. Telephone/cellular
    // calls must never collect private contact details by microphone.
    if (tool.name === 'open_contact_form') return channel === 'browser';
    if (tool.name === 'transfer_to_human') return channel === 'browser' && transfer;
    return true;
  });
}

export function describeEnvironment(env:ReturnType<typeof limitedEnvironment>, tools:ReturnType<typeof voiceTools>) {
  const list = tools.map(tool => tool.name);
  return [
    'Voice tools available in this session: ' + (list.join(', ') || 'none'),
    'Zoho CRM: ' + env.zoho.crm + '. Desk: ' + env.zoho.desk + '. Bookings: ' + (env.zoho.bookings ?? unknown) + '. Billing: ' + (env.zoho.billing ?? unknown),
    'Calendar: ' + (env.calendarVerified===false ? unknown : env.calendar ? configured : inactive),
    'Configured integrations are not proof of operational access. Billing and messaging are not direct public voice tools. Business hours timezone: Africa/Cairo.',
    tools.some(tool=>tool.name==='transfer_to_human') ? 'Human escalation can be requested. Never promise a connection.' : 'Live transfer unavailable.'
  ].join('\n');
}
