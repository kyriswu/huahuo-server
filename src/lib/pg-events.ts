import type pg from 'pg';
type Channel='task_events'|'document_parser_callbacks'|'processing_node_events'|'bearer_auth_cache'|'app_events'|'home_module_changes'|'asset_read_changes';
type Listener=(payload?: string)=>void;
const defaultChannels: readonly Channel[] = ['task_events','document_parser_callbacks','processing_node_events'];
/** One shared LISTEN socket per role; notifications only wake readers of durable state. */
export class PgEvents {
 private client?:pg.PoolClient;private connecting?:Promise<void>;private reconnect?:NodeJS.Timeout;private closed=false;private connectedOnce=false;
 get listening(){return !!this.client && !this.closed;}
 onDisconnect?:()=>void;
 private readonly listeners=new Map<string,Set<Listener>>();
 constructor(private readonly pool:pg.Pool, private readonly channels:readonly Channel[]=defaultChannels){}
 private changed=(message:pg.Notification)=>{
  for(const fn of this.listeners.get(message.channel+':'+message.payload)??[])fn();
  for(const fn of this.listeners.get(message.channel)??[])fn(message.payload);
 };
 private disconnected=()=>{const client=this.client;this.client=undefined;client?.removeListener('notification',this.changed);client?.removeListener('error',this.disconnected);client?.release(true);if(client)this.onDisconnect?.();if(!this.closed&&this.listeners.size&&!this.reconnect){this.reconnect=setTimeout(()=>{this.reconnect=undefined;void this.connect().catch(this.disconnected);},3000);this.reconnect.unref();}};
 private connect(){
  if(this.closed)return Promise.reject(new Error('EVENTS_CLOSED'));
  if(this.client)return Promise.resolve();
  return this.connecting??=(async()=>{
   const client=await this.pool.connect();
   let failed = false;
   const onError = () => { failed = true; };
   client.on('error',onError);
   try{for(const channel of this.channels)await client.query(`LISTEN ${channel}`);
    if(failed)throw new Error('LISTENER_LOST');
    if(this.closed){client.release();return;}
    this.client=client;client.on('notification',this.changed);client.on('error',this.disconnected);
    if(this.connectedOnce)for(const callbacks of this.listeners.values())for(const fn of callbacks)fn();this.connectedOnce=true;
   }catch(error){client.release(true);throw error;}finally{client.off('error',onError);}
  })().finally(()=>{this.connecting=undefined;});
 }
 async subscribe(channel:Channel,key:string|null,fn:Listener){
  const name=key===null?channel:channel+':'+key,callbacks=this.listeners.get(name)??new Set();callbacks.add(fn);this.listeners.set(name,callbacks);
  try{await this.connect();}catch{this.disconnected();}
  return ()=>{callbacks.delete(fn);if(!callbacks.size)this.listeners.delete(name);};
 }
 async close(){this.closed=true;if(this.reconnect)clearTimeout(this.reconnect);await this.connecting?.catch(()=>undefined);this.listeners.clear();const client=this.client;this.client=undefined;if(client){client.removeListener('notification',this.changed);client.removeListener('error',this.disconnected);await client.query('UNLISTEN *').catch(()=>undefined);client.release();}}
}
