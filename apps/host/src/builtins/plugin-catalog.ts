import type { Context } from '@deepseek-ai/cordis';
import { DatabaseSync } from 'node:sqlite';
import type { HostPlugin, PluginConfig } from '../plugins.ts';
import { databasePath } from './services/session-store.ts';

const clock:HostPlugin=api=>{
  api.tool({name:'local_time',description:'查询本机当前时间和时区偏移',capability:'plugin.invoke',
    parameters:{type:'object',properties:{},additionalProperties:false},
    async execute(){const date=new Date();return {ok:true,content:api.config.utc===true?date.toISOString():date.toString()};}});
};
clock.settings={utc:false};

// 只装配随正式产物提供的插件，不从数据库加载脚本或解析模块路径。
export function officialPlugins(ctx:Context,dir:string,initial:string,demo:boolean):PluginConfig {
  const profiles={read:{plugins:[],tools:['read']},chat:{plugins:[],tools:[]}};
  if(demo)return {initial,profiles:{...profiles,default:{plugins:[]}},catalog:{}};
  const db=new DatabaseSync(databasePath(dir,'sessions.sqlite'));
  ctx.effect(()=>()=>db.close());
  db.exec(`CREATE TABLE IF NOT EXISTS plugin_preferences(profile TEXT, plugin TEXT, enabled INTEGER NOT NULL, config TEXT NOT NULL, PRIMARY KEY(profile,plugin))`);
  const row=db.prepare("SELECT enabled,config FROM plugin_preferences WHERE profile='default' AND plugin='clock'").get();
  const utc=row?JSON.parse(String(row.config)).utc:false;
  if(typeof utc!=='boolean'||(row&&row.enabled!==0&&row.enabled!==1))throw Error('invalid plugin preferences');
  return {initial,catalog:{clock},profiles:{...profiles,default:{plugins:[{id:'clock',config:{utc}}]}},
    preferences:{disabled:row?.enabled===1?[]:['default/clock'],save(profile,input){
      if(profile!=='default'||input.id!=='clock'||typeof input.config.utc!=='boolean')throw Error('invalid plugin settings');
      db.prepare('INSERT OR REPLACE INTO plugin_preferences VALUES(?,?,?,?)').run(profile,input.id,+input.enabled,JSON.stringify({utc:input.config.utc}));
    }}};
}
