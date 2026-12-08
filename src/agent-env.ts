import {buildTools, type IntentSpec} from './lib/conversation-manager/manager';

export type VoiceChannel = 'browser' | 'phone';
export function limitedEnvironment() {
  return {limited:true, disabled:new Map<VoiceChannel, Set<string>>(), calendar:null as string|null,
    zoho: {crm:'غير متحقق', desk:'غير متحقق'} };
}

export async function loadVoiceEnvironment(db:D1Database, tenant:string) {
  try {
    const [policy, calendar, zoho] = await Promise.all([
      db.prepare('SELECT channel,tool_name FROM tenant_tools WHERE tenant_slug=? AND enabled=0').bind(tenant).all<{channel:VoiceChannel;tool_name:string}>(),
      db.prepare('SELECT provider FROM calendar_integrations WHERE tenant_slug=? AND enabled=1').bind(tenant).first<{provider:string}>(),
      db.prepare(`SELECT i.service, EXISTS(SELECT 1 FROM zoho_exports e WHERE e.tenant_slug=i.tenant_slug
        AND e.service=i.service AND e.connection_revision=i.revision AND e.status='confirmed'
        AND length(trim(e.external_id))>0 AND e.updated_at>=unixepoch()-3600) AS recent_receipt
        FROM zoho_integrations i WHERE i.tenant_slug=? AND i.enabled=1 AND i.service IN ('crm','desk')`)
        .bind(tenant).all<{service:'crm'|'desk';recent_receipt:number}>()
    ]);
    const disabled = new Map<VoiceChannel, Set<string>>();
    for (const row of policy.results) {
      const names = disabled.get(row.channel) ?? new Set<string>();
      names.add(row.tool_name);
      disabled.set(row.channel,names);
    }
    const services = {crm:'غير مفعّل', desk:'غير مفعّل'};
    for (const item of zoho.results) {
      services[item.service] = item.recent_receipt ? 'متاح حسب إيصال حديث لنفس الربط' : 'مُعدّ، غير متحقق';
    }
    return {limited:false, disabled, calendar:calendar?.provider ?? null,
      zoho:services};
  } catch {
    return limitedEnvironment();
  }
}

export function voiceTools(env:ReturnType<typeof limitedEnvironment>, channel:VoiceChannel, intents:IntentSpec[], transfer:boolean) {
  return buildTools(intents).filter(tool => {
    if (env.limited) return false;
    if (env.disabled.get(channel)?.has(tool.name)) return false;
    if (tool.name === 'perform_action') return channel === 'browser' && intents.some(intent=>intent.action);
    if (tool.name === 'transfer_to_human') return channel === 'browser' && transfer;
    return true;
  });
}

export function describeEnvironment(env:ReturnType<typeof limitedEnvironment>, tools:ReturnType<typeof voiceTools>) {
  const list = tools.map(tool => tool.name + ' — ' + tool.description.split('. ')[0]);
  return [
    'Voice tools available in this session: ' + (list.join('\n') || 'none'),
    'Zoho CRM: ' + env.zoho.crm + '. Desk: ' + env.zoho.desk,
    'Calendar: ' + (env.limited ? 'غير متحقق' : env.calendar ? 'مُعدّ، غير متحقق' : 'غير مفعّل'),
    'Messaging: غير مفعّل في القناة الصوتية. Business hours timezone: Africa/Cairo.',
    tools.some(tool=>tool.name==='transfer_to_human') ? 'Human escalation can be requested. Never promise a connection.' : 'Live transfer unavailable.'
  ].join('\n');
}
