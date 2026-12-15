/** Local-first rule classifier, v1.0. No network, no database writes, no personal data. */
export const CATEGORIES = Object.freeze([
  {id:'meals',name:'正常餐饮',color:'#3974A9'},
  {id:'drinks',name:'咖啡茶饮',color:'#C49B58'},
  {id:'snacks',name:'零食水果及商超',color:'#789DA8'},
  {id:'ecommerce',name:'电商消费',color:'#826DA6'},
  {id:'transport',name:'交通出行',color:'#567B8C'},
  {id:'life',name:'日常生活服务',color:'#A27A60'},
  {id:'other',name:'其他明确支出',color:'#929AA9'}
]);
const clean = v => String(v ?? '').normalize('NFKC').trim().replace(/\s+/gu,'');
const text = v => { const x=clean(v); return /^[-—–]+$/.test(x)?'':x; };
const norm = v => text(v).toLowerCase();
const pick = (r,keys) => {for(const k of keys){if(r[k]!==undefined && r[k]!==null && String(r[k]).trim()!=='')return r[k];}return '';};
const field = (r,...keys)=>text(pick(r,keys));
// Exact decimal handling for CNY in this input contract. Reject rather than round unsupported precision.
export function amountMinor(v){const s=clean(v).replace(/,/g,'');const m=/^([+-]?)(\d+)(?:\.(\d{1,2}))?$/.exec(s);if(!m)return null;const n=BigInt(m[2])*100n+BigInt((m[3]||'').padEnd(2,'0'));return m[1]==='-'?-n:n;}
const PREFIX = /^(?:\(特约\))?(?:支付宝|财付通|微信支付|微信|网银在线|京东支付|抖音支付|付费通\(拼多多支付\)|拼多多支付)[-_:：—]+/iu;
const GENERIC = /^(?:支付宝|财付通|微信支付|微信|消费|扫二维码付款|二维码付款|财付通\(银联云闪付\)|网银在线|京东支付|抖音支付(?:科技有限公司)?|银联|微信转账|群收款|转账|代付|快捷支付|无卡支付)$/iu;
const ALIASES = new Map([
 ['杭州企鹅科技有限公司','企鹅科技'],['美团平台商户','美团'],['好想来品牌零食','好想来'],['好想来零食乐园','好想来'],['赵一鸣零食连锁','赵一鸣']
]);
function merchant(v){let s=norm(v),next;do{next=s.replace(PREFIX,'');if(next===s)break;s=next;}while(s);return GENERIC.test(s)?'':(ALIASES.get(s)||s);}
export function merchantIdentity(input){const t=adaptTransaction(input), name=merchant(t.counterparty), note=remarkMerchant(t.remark), raw=norm(t.counterparty)+' '+norm(t.summary)+' '+norm(t.remark);return {merchantKey:name||note||null, merchantEvidence:name?'counterparty':note?'remark':null, paymentTags:[...new Set([/支付宝/u.test(raw)?'支付宝':null,/财付通|微信支付|微信转账/u.test(raw)?'微信/财付通':null,/拼多多/u.test(raw)?'拼多多':null,/京东/u.test(raw)?'京东':null,/抖音支付/u.test(raw)?'抖音支付':null,/银联/u.test(raw)?'银联':null].filter(Boolean))]};}

function remarkMerchant(v){let s=norm(v);if(!s)return ''; // bank-specific wrappers, not arbitrary digit deletion
  s=s.replace(/^订单[0-9a-z]+[,，:：]/i,'').replace(/^\d{4}b\d{8,}(?=[\p{Script=Han}a-z])/iu,'').replace(/^\d{12,}(?=微信转账|群收款)/u,'');
  if(/^\d/.test(s)||/^(?:非信用卡流水|订单|银联转账|零钱提现|--)/.test(s))return '';
  return merchant(s);
}
const match = (s,re)=>!!s&&re.test(s);
const contains = (s,parts)=>parts.some(p=>s.includes(norm(p)));
const knownRules = [
 {id:'drinks',rule:'drink_merchant',re:/瑞幸咖啡|库迪咖啡|cotti(?:coffee)?|星巴克|luckin|茶瀑布|蜜雪冰城|喜茶|奈雪|霸王茶姬|茶百道|古茗|沪上阿姨|一点点奶茶|桃幽饮品|奶茶|咖啡|鲜榨果汁/u},
 {id:'meals',rule:'meal_merchant',re:/早阳包子|米村拌饭|包子|拌饭|炸鸡腿|牛肉板面|伊兰汇美食|手撕烤鸭|水西门烤鸭|小吃店|赵记生煎|餐饮|新疆(?:正宗)?馕|萨莉亚|肉夹馍|袁记云饺|饭店|食堂|饭卡充值|校园卡餐费|上海拉扎斯信息科技/u},
 {id:'snacks',rule:'snack_merchant',re:/好想来|赵一鸣(?:零食)?|零食|水果(?:部|店)|生鲜超市|生活超市|便利(?:店|公司)|世纪华联|旭旺超市|百盛润家|罗森|友宝昂莱|稻香村|义利bread|泸溪河食品|超市/u},
 {id:'transport',rule:'transport_merchant',re:/中国铁路网络|铁路12306|12306|市政交通一卡通|高德(?:信息技术|云信科技)|地铁|公交|出租车|网约车|滴滴出行|共享单车/u},
 {id:'life',rule:'life_merchant',re:/清泉洗衣|云裳物联|窝趣云打印|小猴云印|丰巢|理发店|洗衣|云打印|按摩店/u},
 {id:'other',rule:'other_merchant',re:/社区卫生服务中心|教育部教育考试院|颐和园管理处|玉渊潭公园管理处|交大体育馆|译林出版社|杭州深度求索|迪卡侬|^valve$/u}
];
// Explicit platform names, not generic payment processors (Alipay, Tenpay, Douyin Pay, Online Banking).
const ecomm = /拼多多|淘宝|天猫|京东|得物|唯品会|苏宁易购|抖音(?:商城|小店)|快手小店/u;
const platformSpecific = /付费通\(拼多多支付\)|\(特约\)京东支付|^京东支付[-_:：—]/u;
const transferRe=/转账|汇入|汇款|代付|入账|提现|无卡支付|无卡消费|快捷支付|数币兑回|定存/u;
const paymentRe=/快捷支付|无卡支付|无卡(?:自助)?消费|二维码支付|扫码|支付宝|财付通|抖音支付|一网通支付|消费/u;
const peerRe=/微信转账|群收款|扫二维码付款|二维码付款/u;
export function adaptTransaction(r){return {id:pick(r,['id','transactionId']),date:pick(r,['date','day','记账日期']),bank:field(r,'bank','所属银行'),accountKey:field(r,'accountKey','account','账户标识'),currency:field(r,'currency','币种'),amount:pick(r,['amount','交易金额']),summary:field(r,'summary','交易摘要'),counterparty:field(r,'counterparty','counterpartyName','对手信息'),counterpartyAccount:field(r,'counterpartyAccount','对方账号/卡号'),counterpartyBank:field(r,'counterpartyBank','对方开户行'),channel:field(r,'channel','交易渠道'),remark:field(r,'remark','purpose','交易用途/备注')};}
function result(kind,rule,evidence,opts={}){return {kind,category:null,suggestedCategory:null,confidence:'high',needsReview:false,rule,evidence,...opts};}
function pending(kind,rule,evidence,suggestedCategory=null){return result(kind,rule,evidence,{suggestedCategory,confidence:suggestedCategory?'medium':'unknown',needsReview:true});}
function category(id,rule,evidence){return result('expense',rule,evidence,{category:id});}
function classifyCore(input,config={}){
 const t=adaptTransaction(input), a=amountMinor(t.amount), s=norm(t.summary), raw=norm(t.counterparty), rem=norm(t.remark), name=merchant(raw), rm=remarkMerchant(rem);
 if(a===null || !t.currency || !['CNY','RMB','人民币'].includes(t.currency.toUpperCase()))return pending('invalid_or_unsupported','amount_currency','缺少有效金额或币种；本版按人民币分处理');
 if(a===0n)return result('zero','zero','零金额');
 // Caller provides explicit per-transaction manual override, never inferred from name or amount.
 const manual=config.manualById&&Object.hasOwn(config.manualById,String(t.id))?config.manualById[String(t.id)]:null;if(manual && t.id!=='' && t.id!==null && t.id!==undefined)return {...manual,rule:'manual',needsReview:false,confidence:'manual',evidence:'用户已确认'};
 if(a>0n && /退款|退货|撤销|冲正/u.test(s))return pending('refund','explicit_refund','银行摘要标明退款，需关联原消费');
 if(/银证转账/u.test(s))return result('asset_movement','securities','银证转账本金');
 if(/享定存|定期存款|定存|理财申购|理财赎回|数币兑回/u.test(s))return result('asset_movement','asset','存款/投资/数字钱包资产转换');
 if(/(?:自助|柜员|atm)?(?:存款|取款)|存入现金|取出现金/u.test(s) && !/利息|结息/.test(s))return result('cash_movement','cash','现金存取，不视为消费或收入');
 if(a>0n && /工资|劳务|奖金|奖学金|结息|利息|理财体验金.*奖励|支付鼓励金/u.test(s))return result('income','explicit_income','银行明确收入摘要');
 const selfName=(config.ownNames||[]).some(x=>norm(x)===raw && raw);
 const acct=clean(t.counterpartyAccount);const selfAcct=/^\d{8,30}$/.test(acct)&&(config.ownAccounts||[]).some(x=>clean(x)===acct);
 if((selfName||selfAcct)&&transferRe.test(s))return pending('own_movement_candidate','own_candidate','对手与本人配置相符；资金性质待匹配或确认');
 if(a>0n)return pending('unclassified_inflow','unknown_income','不能仅凭入账认定收入');
 // Explicit user-confirmed rule, scoped to meaningful evidence. No broad provider-only or account-only matching.
 for(const rule of config.merchantRules||[]){if(!CATEGORIES.some(c=>c.id===rule.category))continue;const key=merchant(rule.merchant);if(!key)continue;if((name===key || (!name&&rm===key))&&(!rule.bank||rule.bank===t.bank)&&(!rule.counterpartyAccount||clean(rule.counterpartyAccount)===acct))return category(rule.category,'user_merchant','已确认商户规则');}
 if(/短信服务费|手续费|账户管理费/u.test(s))return category('other','bank_fee','明确银行服务费');
 // In this dataset campus names are also used for other services. Only explicit recharge or confirmed scoped rule may be automatic.
 const campus=(config.campusMerchants||[]).some(x=>norm(x)===(name||rm));
 if(campus){if(/饭卡充值|餐卡充值|食堂充值|校园卡餐费/u.test(s+rem))return category('meals','canteen_explicit','明确饭卡充值');
   if((config.campusRechargeAccounts||[]).some(x=>x.bank===t.bank&&clean(x.account)===acct&&acct&&x.minMinor!==undefined&&x.maxMinor!==undefined&&-a>=BigInt(x.minMinor)&&-a<=BigInt(x.maxMinor)))return category('meals','canteen_user_rule','用户确认的饭卡商户账号与银行');
   if(-a>=9000n&&-a<=15000n&&paymentRe.test(s))return pending('unclassified_payment','canteen_candidate','校园商户+90—150元充值样式，非确定证据','meals');
   return pending('unclassified_payment','campus_unknown','学校收款不必然是餐费');}
 if(peerRe.test(raw+' '+rem) || /转账|汇款/u.test(s))return pending('unclassified_outflow','peer_transfer','个人转账或二维码付款，真实用途待确认');
 // A concrete named restaurant etc. wins over payment channel. Explicit shopping platform wins for otherwise unknown merchants.
 const names=[name,rm].filter(Boolean);
 const hits=knownRules.filter(x=>names.some(n=>match(n,x.re)));
 const shopping=ecomm.test(raw+' '+rem)||platformSpecific.test(raw)||/^抖音支付[-_:：—].*旗舰店/u.test(raw);
 if(hits.length){const kinds=[...new Set(hits.map(x=>x.id))];if(kinds.length>1)return pending('unclassified_payment','conflicting_merchants','商户与备注分类冲突');
   // Explicit platform checkout groups products by shopping channel, except direct food-service evidence.
   if(shopping&&!['meals','drinks'].includes(kinds[0]))return category('ecommerce','ecommerce_platform','明确电商平台');
   return category(hits[0].id,hits[0].rule,'商户或结构化备注命中');}
 if(shopping)return category('ecommerce','ecommerce_platform','明确电商平台');
 if(names.some(n=>/张一元/u.test(n)))return pending('unclassified_payment','tea_shop_candidate','茶叶零售或即饮消费，需确认','drinks');
 if(names.some(n=>/美团|饿了么/u.test(n)))return pending('unclassified_payment','food_platform_candidate','美团/饿了么可能包含非餐饮订单','meals');
 return pending(paymentRe.test(s)?'unclassified_payment':'unclassified_outflow','insufficient_evidence','缺少可靠消费用途证据');
}
export function classifyTransaction(input,config={}){return {...merchantIdentity(input),...classifyCore(input,config)};}
// Batch pairing: unique, mutually matching opposite amount, currency, distinct accounts/banks and same or adjacent date.
// Both sides must already be own-movement candidates. No amount-only or same-name-only automatic match.
export function classifyBatch(inputs,config={}){
 const ts=inputs.map(adaptTransaction), out=inputs.map(t=>classifyTransaction(t,config));
 const days=t=>/^\d{4}-\d\d-\d\d$/.test(String(t.date))?Date.parse(t.date)/86400000:NaN;
 const pool=out.map((r,i)=>r.kind==='own_movement_candidate'?i:-1).filter(i=>i>=0);
 const candidates=i=>pool.filter(j=>i!==j&&ts[i].bank&&ts[j].bank&&ts[i].bank!==ts[j].bank&&ts[i].currency===ts[j].currency&&amountMinor(ts[i].amount)===-amountMinor(ts[j].amount)&&Math.abs(days(ts[i])-days(ts[j]))<=1);
 for(const i of pool){const m=candidates(i);if(m.length!==1)continue;const j=m[0];const back=candidates(j);if(back.length!==1||back[0]!==i)continue;out[i]={...out[i],...result('own_transfer','matched_transfer','本人候选流水跨行唯一等额反向匹配',{relatedId:ts[j].id||null})};}
 // Refunds: require a unique prior-or-same-day confirmed expense with identical merchant, currency, account and exact amount.
 // Partial, ambiguous or generic-processor refunds stay pending. Never infer from amount alone.
 for(let i=0;i<out.length;i++){if(out[i].kind!=='refund'||!out[i].needsReview)continue;const t=ts[i], m=merchant(t.counterparty)||remarkMerchant(t.remark),d=days(t);if(!m||!t.accountKey||!Number.isFinite(d))continue;
   const c=ts.map((q,j)=>({q,j})).filter(({q,j})=>out[j].kind==='expense'&&q.accountKey===t.accountKey&&q.currency===t.currency&&(merchant(q.counterparty)||remarkMerchant(q.remark))===m&&amountMinor(q.amount)===-amountMinor(t.amount)&&d>=days(q)&&d-days(q)<=90);
   // Multiple identical refunds must not consume one purchase twice.
   const siblings=ts.filter((q,j)=>j!==i&&out[j].kind==='refund'&&q.accountKey===t.accountKey&&q.currency===t.currency&&(merchant(q.counterparty)||remarkMerchant(q.remark))===m&&amountMinor(q.amount)===amountMinor(t.amount));
   if(c.length===1&&!siblings.length)out[i]={...out[i],...result('refund','matched_refund','同账户同商户唯一全额退款',{category:out[c[0].j].category,relatedId:c[0].q.id||null})};
 }
 return out;
}
