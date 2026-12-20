import type { Bubble, MotionGroup, MotionFrame, MotionScene } from '@closechat/plugin-sdk';

export const bubble: Bubble = {
  masked: { placeholder:'消息已上锁',
    badge: { align:'bottom', icon:'lock', label:'临时查看', action:'reveal' } },
  revealed: { badge: { align:'bottom', icon:'unlock', label:'重新上锁', action:'conceal' } },
  feedback: {
    preference:'motion',
    marked:{clip:'lockConfirm',acknowledge:{message:'消息已上锁',button:'确定'}},
    released:{clip:'confirm',acknowledge:{message:'已移除保护',button:'确定'}},
    displayed:{clip:'unlock'}, cleared:{clip:'lock'},
  },
};

// Author's SVG study, in its original time base and coordinates. The extension
// computes the geometry in isolation; no guest script is mounted on the page.
const clamp = (x:number) => Math.max(0, Math.min(1, x));
const smooth = (t:number) => (t = clamp(t), t * t * (3 - 2 * t));
const lerp = (a:number, b:number, k:number) => a + (b - a) * k;

// Shape-preserving cubic Hermite interpolation. Stop at turning points,
// never coast through a mechanical stop or ring between two flat samples.
function track(rows:number[][]) {
  const tangents = rows.map((r,i) => r.map((v,j) => {
    const a = rows[i-1], b = rows[i+1];
    const l = a ? (v-a[j]!)/(r[0]!-a[0]!) : 0;
    const h = b ? (b[j]!-v)/(b[0]!-r[0]!) : 0;
    if (!a) return h;
    if (!b) return l;
    return l*h <= 0 ? 0 : 2*l*h/(l+h);
  }));
  return (t:number):number[] => {
    if (t <= rows[0]![0]!) return rows[0]!.slice(1);
    const i = rows.findIndex(r => r[0]! >= t);
    if (i < 0) return rows[rows.length-1]!.slice(1);
    const a = rows[i-1]!, b = rows[i]!, dt = b[0]!-a[0]!, u = (t-a[0]!)/dt;
    return a.slice(1).map((v,k) => {
      const j = k+1;
      return lerp(v,b[j]!,smooth(u)) + u*(1-u)*dt*((1-u)*tangents[i-1]![j]!-u*tangents[i]![j]!);
    });
  };
}

const ink = track([
  [34,0],[35,.1],[36,.4],[39,19],[42,43],[45,70],[46,79],
  [47,90],[51,116],[54,138],[57,157],[60,173],[63,187],[66,200],
  [69,211],[72,219],[78,234],[83,242],[85,244]
]);
// Angular frequencies in rad/s, damping rates in 1/s. Both responses
// are analytic so a scrub, replay and slow motion have identical poses.
function spring(t:number, damping:number, frequency:number) {
  if (t <= 0) return 0;
  return 1 - Math.exp(-damping*t) * (Math.cos(frequency*t)
    + damping/frequency * Math.sin(frequency*t));
}
function impulse(t:number, damping:number, frequency:number) {
  if (t <= 0) return 0;
  return Math.exp(-damping*t)*Math.sin(frequency*t)/frequency;
}
// Integrate a short ramp in velocity, so the chassis takes up the force
// over the first few frames instead of changing speed in a single frame.
function ramp(t:number, width:number) {
  if (t<=0) return 0;
  return t<width ? .5*t*t/width : t-width/2;
}

// One release drives the latch, pivot and the whole mass. The free end
// needs 36 units of clearance. It turns as soon as it clears that lip.
// Output: centre X, centre Y, roll, vertical travel, yaw.
function release(ms:number) {
  const t=(ms-70)/1000;
  const press=smooth(ms/70);
  const bodyTime=ramp(t-.008,.08);
  const tail=1-smooth((ms-705)/235);
  const lift=72*(1+(spring(t,16,27)-1)*tail);
  const yaw=180*(1+(spring(t-.045,11.2,14.6)-1)*tail);
  const shift=spring(t-.04,8.7,11.7);
  const x=420+4*press-71*(1+(shift-1)*tail);
  const y=274+17*press+12*(1+(spring(t,20,22)-1)*tail)-1600*impulse(bodyTime,6.85,15.8)*tail;
  // The torsional response lags the lift and leads the horizontal drift.
  const tilt=-1.65*press*(1-spring(t-.025,10,16))
    + 163*impulse(ramp(t-.053,.074),6.9,15.4);
  return [x,y,tilt*tail,lift,yaw];
}

// Align above the receiver before the downstroke. Impact is at 446 ms.
// ms / centre X / centre Y / roll / vertical travel / yaw in degrees
const close = track([
  [0,353,303,0,72,180],[54,351,309,-1.5,73,180],[103,357,302,-3.6,79,169],
  [187,388,272,-4.4,95,104],[274,413,249,-1.5,95,21],
  [326,420,245,.75,102,0],[357,420,247,.92,105,0],
  [386,420,250,.72,95,0],[416,420,256,.42,61,0],[446,420,266,0,0,0]
]);
function latch(ms:number) {
  if (ms < 446) return close(ms);
  // The impact changes velocity, not position. Damped free response around y=274.
  const t=(ms-446)/1000, attenuation=Math.exp(-8.6*t)*(1-smooth((t-.38)/.19));
  return [420,274+attenuation*(78*Math.sin(19*Math.PI*t/3)-8*Math.cos(19*Math.PI*t/3)),
          -2.5*attenuation*Math.sin(21*t),0,0];
}
// Both confirmations use the same card path, in opposite directions.
const takeOver = track([
  [290,348,906,-6.2,1],[340,356,695,-6.2,1],[380,364,559,-6.2,1],
  [420,373,460,-6.15,1],[460,383,386,-5.8,1],[500,393,331,-4.8,1],
  [540,402,287,-3.1,1],[580,410,255,-1.35,1],[620,418,233,.38,1],
  [662,425,219,1.97,1],[708,429,215,3.1,1],[755,430,224,3.34,1],
  [826,427,258,2.4,1],[900,421,281,.55,1],[948,419,285,-.4,1],
  [1015,418.5,278,-.6,1],[1100,420,271,-.08,1],[1190,420.3,274,.12,1],
  [1290,420,274,0,1],[1340,420,274,0,1]
]);
const confirmationDelay=230;
const unlockStart=722;
const unlockDuration=940;
const durations={lock:1020,unlock:unlockDuration,confirm:unlockStart+unlockDuration,lockConfirm:1340+confirmationDelay};

// Only rewind the card. The closed lock grows into view before its
// independent release starts, with the same spring as temporary viewing.
function retreatClock(ms:number) {
  const lead=1-clamp(ms/72);
  return Math.max(0,1020-ms+320*lead*lead);
}
type Clip=keyof typeof durations;
type Pose=[number,number,number,number,number];
const round=(n:number)=>Math.round(n*1000)/1000;

function padlock(x:number,y:number,roll:number,lift:number,angle:number,scale=1):MotionGroup {
  const a=angle*Math.PI/180, dx=-Math.cos(a), dy=.12*Math.sin(a);
  const p=(u:number,v:number)=>round(96+dx*u)+' '+round(v-lift+dy*u);
  const bow='M'+p(0,78)+' L'+p(0,-67)+
    ' C'+p(0,-127)+' '+p(39,-170)+' '+p(96,-170)+
    ' C'+p(153,-170)+' '+p(192,-127)+' '+p(192,-67)+' L'+p(192,-23);
  return {pose:[x,y,roll,scale],paths:[
    {d:bow,stroke:42},
    {d:'M-94-38H94Q158-38 158 26V128Q158 192 94 192H-94Q-158 192-158 128V26Q-158-38-94-38Z'},
    {d:'M-14 80A30 30 0 1 1 14 80L17 113Q18 123 8 123H-8Q-18 123-17 113Z',cut:true},
  ]};
}

function card(pose:number[],mark:number):MotionGroup {
  const length=ink(mark)[0]!;
  const v=clamp(length/79),w=clamp((length-79)/165);
  let d='M-73 12 L'+round(lerp(-73,-22,v))+' '+round(lerp(12,73,v));
  if(w>0)d+=' L'+round(lerp(-22,68,w))+' '+round(lerp(73,-67,w));
  return {pose:[pose[0]!,pose[1]!,pose[2]!,pose[3]!],paths:[
    {d:'M-129-144H129Q184.5-144 184.5-88.5V88.5Q184.5 144 129 144H-129Q-184.5 144-184.5 88.5V-88.5Q-184.5-144-129-144Z',outline:58},
    {d,stroke:24.8*smooth((mark-34)/2.1),cut:true},
  ]};
}

export function poseAt(clip:Clip,ms:number):MotionFrame {
  const closing=clip==='lockConfirm'||clip==='lock';
  const releaseTime=clip==='confirm'?Math.max(0,ms-unlockStart):ms;
  const [x,y,roll,lift,yaw]=(closing?latch(ms):release(releaseTime)) as Pose;
  const groups:MotionGroup[]=[];
  let centre=y;
  if(clip==='confirm'||clip==='lockConfirm'){
    const t=closing?ms-confirmationDelay:retreatClock(ms);
    const front=takeOver(t);
    front[0]!+=32*(1-smooth((t-350)/270));
    const depth=closing?smooth((t-294)/307):1-smooth((ms-570)/307);
    const lockY=closing?lerp(y,250,depth):y-24*depth;
    if(t<610)groups.push(padlock(
      closing?lerp(x,414,depth):x-6*depth,
      lockY,closing?lerp(roll,3.4,depth):roll+3.4*depth,
      lift,yaw,1-.46*depth,
    ));
    if(front[1]!<863)groups.push(card(front,34+(t-482)/9.2));
    centre=lerp(closing?y:lockY,front[1]!,smooth((t-428)/158));
  }else groups.push(padlock(x,y,roll,lift,yaw));
  const light=clamp((centre-170)/180);
  return {groups,shift:light*38-24,shadow:[.36+.64*light,.74+.26*light]};
}

export function motion(clip:Clip):MotionScene {
  if(!Object.hasOwn(durations,clip))throw Error('plugin_input');
  const ms=durations[clip], duration=ms/.77;
  const count=Math.ceil(duration*120/1000);
  return {duration,viewBox:[0,-142,840,832],gradient:[286,60,543,483],
    frames:Array.from({length:count+1},(_,i)=>poseAt(clip,ms*i/count))};
}
