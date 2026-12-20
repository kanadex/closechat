import type { SurfaceHostApi } from '@closechat/plugin-sdk';

const api:SurfaceHostApi=window.closechat;
const form=document.querySelector('form')!;
const secret=form.querySelector<HTMLInputElement>('input[type=password]')!;
const tag=form.querySelector<HTMLInputElement>('#tag')!;
const button=form.querySelector('button')!;
const notice=document.querySelector('p')!;
let step:'enlist'|'review'|'assign'='review';
function render(next:typeof step,message:string){
  step=next;
  secret.value='';
  secret.disabled=next==='assign';
  tag.disabled=next==='review';
  secret.parentElement!.hidden=secret.disabled;
  tag.parentElement!.hidden=tag.disabled;
  if(tag.disabled)tag.value='';
  notice.textContent=message;
  button.textContent={enlist:'启用签收',review:'验证',assign:'保存并指定本机'}[step];
  form.hidden=false;
  api.resize(document.body.scrollHeight);
}
function theme({mode,accent}:Awaited<ReturnType<typeof api.theme.get>>){
  document.documentElement.style.colorScheme=mode;
  document.documentElement.style.setProperty('--accent',/^#[0-9a-f]{6}$/i.test(accent)?accent:'#0f6cbd');
}
api.theme.onChange(theme);
api.settings.onLock(()=>render('review','请重新验证'));
form.onkeydown=event=>{
  if(event.key==='Enter'&&!event.isComposing){
    event.preventDefault();
    button.click();
  }
};
button.onclick=async()=>{
  if(button.disabled||!form.reportValidity())return;
  button.disabled=true;
  const value=secret.value;
  secret.value='';
  try {
    if(step==='enlist')await api.command('enlist',{secret:value,tag:tag.value});
    else if(step==='review'){
      const data=await api.settings.unlock<{tag:string;assigned:boolean}>(value);
      tag.value=data.tag;
      render('assign',data.assigned?'当前由本机签收':'保存后将改由本机签收');
      return;
    }else{
      await api.settings.run('assign',{tag:tag.value});
      await api.settings.lock();
    }
    render('review','已保存');
  }catch{notice.textContent='未完成，请检查口令和标记';}
  finally{button.disabled=false;}
};
api.ready.then(async()=>{
  theme(await api.theme.get());
  const {ready}=await api.command('exists',{}) as {ready:boolean};
  render(ready?'review':'enlist',ready?'':'只保护以 [标记] 开头的来信');
  button.disabled=false;
}).catch(()=>{notice.textContent='暂时无法读取签收设置';});
