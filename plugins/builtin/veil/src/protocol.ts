/* The account policy and the public operations of this plugin travel with its package. */
import type { PasskeyAssertionCredential, PasskeyAssertionOptions, PasskeyRegistrationCredential, PasskeyRegistrationOptions } from '@closechat/plugin-sdk';

export type ForwardPolicy = 'always' | 'crossScopeOnly' | 'never';
export type Timing=Record<string,'now'|'leave'|'60'|'300'|'900'>;
export type Rule = {kind?:'any'|'attachment'|'record'|undefined;keyword:string;match:'exact'|'fuzzy';sender:string;conversation:string|null};
export const defaultRule:Rule={keyword:'',match:'exact',sender:'all',conversation:null};
export const errorLabels: Record<string, string> = {
  plugin_expired: '设置已重新上锁，请重新验证',
  rate_limited: '操作过于频繁，请稍后重试',
  access_denied: '口令不正确',
  access_unconfigured: '请先设置独立口令',
  passkey_cancelled: '通行密钥验证已取消或超时',
  passkey_origin: '当前站点无法使用通行密钥，请检查域名和浏览器权限',
  passkey_exists: '此认证器已经登记过通行密钥',
  plugin_timeout: '请求超时，请重试',
  access_passkey: '当前无法使用通行密钥',
  access_unavailable: '所选消息已不在可保护范围',
  plugin_stale: '设置已变化，请重新读取规则后再保存',
  plugin_conflict: '该操作与现有状态冲突',
  plugin_input: '请检查输入内容',
  plugin_invalid: '当前操作不可用',
  plugin_response: '插件返回了无法识别的结果',
  plugin_disabled: '插件当前已停用',
  plugin_storage_missing: '数据表尚未同步',
};

export type VeilCommand =
  | {action:'status'}
  | {action:'setup';secret:string}
  | {action:'settings';secret:string}
  | {action:'configure';forwardPolicy?:ForwardPolicy;timing?:Timing;preferences?:Record<string,boolean>;secret:string;rules:Rule[];revision:number}
  | {action:'rotate';secret:string;next:string}
  | {action:'newRecovery';secret:string}
  | {action:'recover';recovery:string;secret:string}
  | {action:'passkeyRegisterStart';secret:string}
  | {action:'passkeyRegisterFinish';credential:PasskeyRegistrationCredential}
  | {action:'devicePolicy';secret:string;restricted:boolean}
  | {action:'passkeyRemove';secret:string;id:string}
  | {action:'settingsKeyStart'}
  | {action:'settingsKeyFinish';credential:PasskeyAssertionCredential}
  | {action:'passkeyUnlockStart';whole?:true;conversation?:string}
  | {action:'passkeyReveal';whole?:true;conversation:string;seqs:number[];credential:PasskeyAssertionCredential}
  | {action:'passkeyRelease';conversation:string;seqs:number[];credential:PasskeyAssertionCredential}
  | {action:'scan';secret:string;cursor?:VeilResult['cursor'];scope:'all'|string}
  | {action:'lock';conversation:string;seqs:number[]}
  | {action:'reveal';whole?:true;conversation:string;seqs:number[];secret:string}
  | {action:'release';conversation:string;seqs:number[];secret:string};
export interface VeilResult {
  forwardPolicy?:ForwardPolicy;
  timing?:Timing; preferences?:Record<string,boolean>; configured:boolean; recoveryAvailable?:boolean; revision?:number; rules?:Rule[]; rows?:{seq:number;text:string}[]; recoveryCode?:string;
  restricted?:boolean; passkeys?:VeilPasskeySummary[]; passkeyRegistration?:PasskeyRegistrationOptions; passkeyAssertion?:PasskeyAssertionOptions;
  cursor?:{created:string;conversation:string;seq:number;revision:number;scope:string};
  scanned?:number; locked?:number; limited?:boolean; changes?:{conversation:string;seqs:number[]}[];
}
export function passkeyActions(keys: readonly VeilPasskeySummary[] = [], restricted = false) {
  const available = !restricted && keys.some(key => key.currentSite !== false);
  const canRegister = !restricted && keys.length < 16 &&
    !keys.some(key => key.currentDevice && key.currentSite !== false);
  return {
    passkey: available,
    ...(canRegister ? { passkeySetup: { label: '添加通行密钥', page: 'register' } } : {}),
  };
}

export interface VeilPasskeySummary { currentSite?:boolean; currentDevice?:boolean; id:string; createdAt:number; signCount:number }

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const kinds = new Set(['any','attachment','record']);
function validRule(value: Rule): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).some(key => !['keyword','kind','match','sender','conversation'].includes(key))) return false;
  if (typeof value.keyword !== 'string' || value.keyword.length > 64 ||
    (value.match !== 'exact' && value.match !== 'fuzzy') || typeof value.sender !== 'string' ||
    (!['all','self','peer'].includes(value.sender) && !uuid.test(value.sender)) ||
    !(value.conversation === null || (typeof value.conversation === 'string' && uuid.test(value.conversation)))) return false;
  return value.kind === undefined ? !!value.keyword.trim() : kinds.has(value.kind) && !value.keyword.trim();
}

export function validate(command: VeilCommand) {
  if (command.action === 'configure') {
    if(command.forwardPolicy!==undefined && !['always','crossScopeOnly','never'].includes(command.forwardPolicy))
      throw Error('plugin_invalid');
    const times=command.timing;
    if(times!==undefined && (!times || typeof times!=='object' || Array.isArray(times) ||
      Object.keys(times).length>65 || Object.entries(times).some(([key,value])=>
        (key!=='all'&&(!uuid.test(key)||key!==key.toLowerCase()))||!['now','leave','60','300','900'].includes(value))))
      throw Error('plugin_invalid');
    if (!Array.isArray(command.rules) || command.rules.length > 32 || !command.rules.every(validRule)
      || !Number.isSafeInteger(command.revision) || command.revision < 0
      || (command.preferences !== undefined && (!command.preferences || typeof command.preferences !== 'object'
        || Array.isArray(command.preferences) || Object.entries(command.preferences).some(([key,value]) => key !== 'motion' || typeof value !== 'boolean'))))
      throw Error('plugin_invalid');
    command.rules = command.rules.map(rule => ({...rule, keyword:rule.keyword.trim()}));
  }
  if (command.action === 'passkeyRemove' && !/^[A-Za-z0-9_-]{1,512}$/.test(command.id)) throw Error('plugin_invalid');
  if (command.action === 'recover' && !/^[a-f0-9]{32}$/.test(command.recovery)) throw Error('plugin_invalid');
}
