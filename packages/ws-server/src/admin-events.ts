import { WebSocketServer, type WebSocket } from 'ws';
import type { Server, IncomingMessage } from 'node:http';

// Dedicated admin process. No chat credentials, keys or device details on this
// channel. Re-authorize each signal and fetch the allowlisted view via HTTP.
export function adminEvents(server:Server,base:string,authorize:(req:IncomingMessage,account:string)=>Promise<void>){
  const wss=new WebSocketServer({noServer:true,maxPayload:128,perMessageDeflate:false});
  const clients=new Map<WebSocket,{account:string;check:()=>Promise<void>;alive:boolean}>();
  server.on('upgrade',(req,stream,head)=>{
    const url=req.url??'';
    if(!url.startsWith(base+'/users/'))return;
    const account=url.slice((base+'/users/').length).split('/')[0]!;
    if(!/^[a-f0-9-]{36}$/.test(account)||url!==base+'/users/'+account+'/devices/events'){stream.destroy();return;}
    const check=()=>authorize(req,account);
    stream.on('error',()=>stream.destroy());
    void check().then(()=>wss.handleUpgrade(req,stream,head,ws=>{
      const state={account,check,alive:true};
      clients.set(ws,state);
      ws.on('error',()=>ws.terminate());
      ws.on('pong',()=>{state.alive=true;});
      ws.on('message',()=>ws.close(1008));
      ws.on('close',()=>clients.delete(ws));
    })).catch(()=>stream.destroy());
  });
  const timer=setInterval(()=>{
    for(const [socket,state] of clients){
      if(!state.alive){socket.terminate();continue;}
      state.alive=false;
      socket.ping();
    }
  },25000);
  timer.unref();
  return {
    async notify(account?:string){
      for(const [socket,state] of clients){
        if(account&&account!==state.account)continue;
        void state.check().then(()=>{if(socket.readyState===socket.OPEN)socket.send('changed');}).catch(()=>socket.close(4403));
      }
    },
    close(){clearInterval(timer);for(const socket of clients.keys())socket.terminate();wss.close();}
  };
}
