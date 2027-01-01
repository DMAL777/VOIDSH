// 普通启动继承用户设置，自测仅使用隔离环境。此模块可单独导入，不启动菜单。
export function consoleEnv(source, test=false){
  const env={...source};
  if(test)for(const key of Object.keys(env))if(/^VSH_/i.test(key))delete env[key];
  return env;
}
